use crate::{ssh, store::Device};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::{Instant, timeout},
};

// Workers belong to the interactive session, never to the MCP server.
struct Worker(JoinHandle<()>);
impl Drop for Worker {
    fn drop(&mut self) {
        self.0.abort()
    }
}

#[derive(Default)]
pub struct Workspace {
    pub target: Option<(Device, String)>,
    monitor: Option<Worker>,
    forwards: HashMap<u16, Worker>,
}
impl Workspace {
    pub fn monitor(&mut self, channel: Option<Channel<Value>>) -> Result<()> {
        self.monitor = None;
        if let Some(channel) = channel {
            let (dev, secret) = self.target.clone().context("需要 SSH 会话")?;
            self.monitor = Some(Worker(tokio::spawn(async move {
                if let Err(e) = sample(&dev, &secret, &channel).await {
                    let _ = channel.send(json!({"error":format!("{e:#}")}));
                }
            })));
        }
        Ok(())
    }
    pub fn tunnel(
        &mut self,
        local: u16,
        remote: Option<u16>,
        channel: Channel<Value>,
    ) -> Result<()> {
        let Some(remote) = remote else {
            self.forwards.remove(&local);
            return Ok(());
        };
        ensure!(local != 0 && remote != 0, "端口范围为 1 到 65535");
        ensure!(!self.forwards.contains_key(&local), "此本地端口已添加");
        let (dev, secret) = self.target.clone().context("需要 SSH 会话")?;
        let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, local))
            .context("无法监听，请更换本地端口")?;
        listener.set_nonblocking(true)?;
        let listener = TcpListener::from_std(listener)?;
        let worker = tokio::spawn(async move {
            let mut links = JoinSet::new();
            loop {
                tokio::select! {
                    next=listener.accept(), if links.len()<16=>{
                        let Ok((stream,_))=next else { let _=channel.send(json!({"stopped":true}));break };
                        links.spawn(forward(stream,dev.clone(),secret.clone(),remote));
                        let _=channel.send(json!({"connections":links.len()}));
                    }
                    Some(result)=links.join_next(),if !links.is_empty()=>{
                        let _=channel.send(json!({"connections":links.len(),"failed":!matches!(result,Ok(Ok(())))}));
                    }
                }
            }
        });
        self.forwards.insert(local, Worker(worker));
        Ok(())
    }
}

// Keep both ends on loopback. Each local stream uses OpenSSH's stdio forwarding.
async fn forward(mut stream: TcpStream, dev: Device, secret: String, remote: u16) -> Result<()> {
    let mut cmd = ssh::command(&dev, &secret, false)?;
    cmd.arg("-W")
        .arg(format!("127.0.0.1:{remote}"))
        .arg(&dev.host)
        .stdin(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = ssh::spawn(cmd)?;
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let (mut read, mut write) = stream.split();
    let upload = async move {
        tokio::io::copy(&mut read, &mut input).await?;
        input.shutdown().await
    };
    tokio::pin!(upload);
    let download = tokio::io::copy(&mut output, &mut write);
    tokio::pin!(download);
    tokio::select! {
        result=&mut upload=>{result?;download.await?;},
        result=&mut download=>{result?;},
    }
    ensure!(
        timeout(Duration::from_secs(5), child.wait())
            .await??
            .success(),
        "转发失败"
    );
    Ok(())
}

const SAMPLE: &str = r#"export LC_ALL=C
test -r /proc/stat && test -r /proc/meminfo || exit 1
os=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release 2>/dev/null | head -1 | tr -d '"')
while read -r request; do
  printf 'AS_PONG\n'
  net=$(awk 'NR>2 && $1!="lo:" {rx+=$2;tx+=$10} END{printf "%.0f %.0f",rx,tx}' /proc/net/dev)
  up=$(cut -d. -f1 /proc/uptime)
  disk=$(df -Pk / | awk 'NR==2 {print $2, $3}')
  awk -v disk="$disk" -v net="$net" -v up="$up" -v os="$os" '/^cpu /{for(i=2;i<=9;i++) t+=$i; idle=$5+$6}
  /^MemTotal:/{m=$2} /^MemAvailable:/{a=$2; ok=1}
  END{if (ok && t && m) printf "AS_STAT %.0f %.0f %.0f %.0f %s %s %s %s\n", t,idle,m,a,disk,net,up,os; else exit 1}' /proc/stat /proc/meminfo || exit 1
done"#;

fn parse(line: &str, last: &mut Option<(u64, u64)>) -> Option<Value> {
    let mut parts = line.strip_prefix("AS_STAT ")?.split_whitespace();
    let mut next = || parts.next()?.parse::<u64>().ok();
    let (total, idle, mem, avail, disk, used) =
        (next()?, next()?, next()?, next()?, next()?, next()?);
    if total < idle || mem == 0 || avail > mem || disk == 0 || used > disk {
        return None;
    }
    let cpu = last.replace((total, idle)).and_then(|(previous, wait)| {
        let delta = total.checked_sub(previous)?;
        let busy = delta.checked_sub(idle.checked_sub(wait)?)?;
        (delta > 0).then(|| (100.0 * busy as f64 / delta as f64).round() as u64)
    });
    let (rx, tx, uptime) = (next(), next(), next());
    let os = parts.collect::<Vec<_>>().join(" ");
    Some(
        json!({"rx":rx,"tx":tx,"uptime":uptime,"os":os,"cpu":cpu,"memory":mem-avail,"total":mem,"disk":used,"capacity":disk}),
    )
}

async fn sample(dev: &Device, secret: &str, channel: &Channel<Value>) -> Result<()> {
    reconnect(|| sample_once(dev, secret, channel)).await
}

struct SampleFailure {
    error: anyhow::Error,
    transient: bool,
    healthy: bool,
}

impl SampleFailure {
    fn stop(error: impl Into<anyhow::Error>) -> Self {
        Self {
            error: error.into(),
            transient: false,
            healthy: false,
        }
    }
}

async fn reconnect<F: Future<Output = SampleFailure>>(
    mut attempt: impl FnMut() -> F,
) -> Result<()> {
    let mut backoff = [2, 4, 8].into_iter();
    loop {
        let failure = attempt().await;
        if !failure.transient {
            return Err(failure.error);
        }
        if failure.healthy {
            backoff = [2, 4, 8].into_iter();
        }
        let Some(delay) = backoff.next() else {
            return Err(failure.error.context("监控连接重试耗尽"));
        };
        tokio::time::sleep(Duration::from_secs(delay)).await;
    }
}

enum SampleError {
    Io(std::io::Error),
    Eof,
    Timeout,
    Protocol,
    Channel(anyhow::Error),
}

async fn read_sample(
    input: &mut (impl tokio::io::AsyncBufRead + Unpin),
    writer: &mut (impl tokio::io::AsyncWrite + Unpin),
    last: &mut Option<(u64, u64)>,
    start: Instant,
) -> std::result::Result<Value, SampleError> {
    writer
        .write_all(b"sample\n")
        .await
        .map_err(SampleError::Io)?;
    let mut line = Vec::new();
    let mut pong = false;
    let mut latency = None;
    for _ in 0..16 {
        line.clear();
        let size = (&mut *input)
            .take(2048)
            .read_until(b'\n', &mut line)
            .await
            .map_err(SampleError::Io)?;
        if size == 0 {
            return Err(SampleError::Eof);
        }
        if size == 2048 {
            return Err(SampleError::Protocol);
        }
        if matches!(line.as_slice(), b"AS_PONG\n" | b"AS_PONG\r\n") {
            pong = true;
            if last.is_some() {
                latency = Some(start.elapsed().as_millis());
            }
        } else if pong && line.starts_with(b"AS_STAT ") {
            let line = std::str::from_utf8(&line).map_err(|_| SampleError::Protocol)?;
            let mut value = parse(line, last).ok_or(SampleError::Protocol)?;
            value["latency"] = json!(latency);
            return Ok(value);
        }
    }
    Err(SampleError::Protocol)
}

async fn drain_diagnostics(
    mut input: impl tokio::io::AsyncRead + Unpin,
    tail: Arc<Mutex<Vec<u8>>>,
) {
    const LIMIT: usize = 8192;
    let mut chunk = [0; 1024];
    while let Ok(count @ 1..) = input.read(&mut chunk).await {
        let mut tail = tail.lock().unwrap();
        let excess = (tail.len() + count).saturating_sub(LIMIT);
        tail.drain(..excess);
        tail.extend_from_slice(&chunk[..count]);
    }
}

fn sample_failure(
    cause: SampleError,
    status: Option<i32>,
    stderr: &[u8],
    connected: bool,
    healthy: bool,
) -> SampleFailure {
    let diagnostic = String::from_utf8_lossy(stderr);
    let lower = diagnostic.to_ascii_lowercase();
    let auth = [
        "permission denied",
        "host key verification failed",
        "host identification has changed",
        "authenticat",
        "host key is known",
        "bad configuration",
        "no matching",
        "passphrase",
    ]
    .iter()
    .any(|message| lower.contains(message));
    let network = [
        "timed out",
        "connection refused",
        "connection reset",
        "broken pipe",
        "network is unreachable",
        "no route to host",
        "connection aborted",
        "temporary failure in name resolution",
    ]
    .iter()
    .any(|message| lower.contains(message));
    let (error, mut transient) = match cause {
        SampleError::Channel(error) => {
            return SampleFailure::stop(error.context("监控输出通道已关闭"));
        }
        SampleError::Protocol => return SampleFailure::stop(anyhow::anyhow!("设备未提供可用指标")),
        SampleError::Timeout => (anyhow::anyhow!("指标读取超时"), true),
        SampleError::Eof => (anyhow::anyhow!("SSH 监控通道已关闭"), connected),
        SampleError::Io(error) => {
            let transient = connected
                && matches!(
                    error.kind(),
                    std::io::ErrorKind::BrokenPipe
                        | std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                        | std::io::ErrorKind::UnexpectedEof
                        | std::io::ErrorKind::TimedOut
                );
            (
                anyhow::Error::new(error).context("监控通道 I/O 失败"),
                transient,
            )
        }
    };
    // A 255 without a known network failure may be an authentication or host
    // key error. Only an already established connection can retry a lost link.
    transient = !auth
        && match status {
            Some(255) => network || (connected && transient),
            Some(0) => transient,
            Some(_) => false,
            None => transient || network,
        };
    let detail = match status {
        Some(255) if auth || !transient => "SSH 连接失败，请先核对主机指纹和认证配置".into(),
        Some(code) => format!("SSH 采样进程退出码 {code}"),
        None => String::new(),
    };
    let error = if detail.is_empty() {
        error
    } else {
        error.context(detail)
    };
    let error = if diagnostic.trim().is_empty() {
        error
    } else {
        error.context(diagnostic.trim().to_owned())
    };
    SampleFailure {
        error,
        transient,
        healthy,
    }
}

async fn sample_once(dev: &Device, secret: &str, channel: &Channel<Value>) -> SampleFailure {
    let start = || -> Result<ssh::GuardedChild> {
        let mut cmd = ssh::command(dev, secret, false)?;
        cmd.arg(&dev.host)
            .arg(SAMPLE)
            .env("LC_ALL", "C")
            .stdin(Stdio::piped());
        ssh::spawn(cmd)
    };
    let mut child = match start() {
        Ok(child) => child,
        Err(error) => return SampleFailure::stop(error),
    };
    let (Some(stdout), Some(mut writer), Some(stderr)) =
        (child.stdout.take(), child.stdin.take(), child.stderr.take())
    else {
        return SampleFailure::stop(anyhow::anyhow!("无法打开采样通道"));
    };
    let mut input = BufReader::new(stdout);
    let tail = Arc::new(Mutex::new(Vec::new()));
    let mut diagnostics = Worker(tokio::spawn(drain_diagnostics(stderr, tail.clone())));
    let mut last = None;
    let mut first_sample = None;
    let mut healthy = false;
    let mut delay = Duration::from_secs(1);
    let cause = loop {
        let start = Instant::now();
        let value = match timeout(
            Duration::from_secs(35),
            read_sample(&mut input, &mut writer, &mut last, start),
        )
        .await
        {
            Ok(Ok(value)) => value,
            Ok(Err(error)) => break error,
            Err(_) => break SampleError::Timeout,
        };
        if let Err(error) = channel.send(value) {
            break SampleError::Channel(error.into());
        }
        let first = first_sample.get_or_insert_with(Instant::now);
        healthy = first.elapsed() >= Duration::from_secs(30);
        tokio::time::sleep(delay).await;
        delay = Duration::from_secs(5);
    };
    if matches!(cause, SampleError::Channel(_) | SampleError::Protocol) {
        return sample_failure(cause, None, &[], first_sample.is_some(), healthy);
    }
    let status = timeout(Duration::from_millis(500), child.wait())
        .await
        .ok()
        .and_then(|result| result.ok())
        .and_then(|status| status.code());
    drop(child);
    if timeout(Duration::from_millis(100), &mut diagnostics.0)
        .await
        .is_err()
    {
        diagnostics.0.abort();
        let _ = (&mut diagnostics.0).await;
    }
    sample_failure(
        cause,
        status,
        &tail.lock().unwrap(),
        first_sample.is_some(),
        healthy,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dropped_sample(healthy: bool) -> SampleFailure {
        SampleFailure {
            error: anyhow::anyhow!("SSH 连接中断"),
            transient: true,
            healthy,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn monitor_retries_after_two_four_and_eight_seconds() {
        let start = Instant::now();
        let mut attempts = Vec::new();
        let result = reconnect(|| {
            attempts.push(start.elapsed().as_secs());
            std::future::ready(dropped_sample(false))
        })
        .await;
        assert_eq!(attempts, [0, 2, 6, 14]);
        assert!(result.unwrap_err().to_string().contains("重试耗尽"));
    }

    #[tokio::test(start_paused = true)]
    async fn healthy_monitor_resets_the_retry_budget() {
        let start = Instant::now();
        let mut attempts = Vec::new();
        let result = reconnect(|| {
            attempts.push(start.elapsed().as_secs());
            let healthy = attempts.len() == 3;
            async move {
                if healthy {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                dropped_sample(healthy)
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(attempts, [0, 2, 6, 38, 42, 50]);
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_monitor_during_backoff_stops_reconnects() {
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let worker = Worker(tokio::spawn(async move {
            let _ = reconnect(|| {
                let _ = sender.send(());
                std::future::ready(dropped_sample(false))
            })
            .await;
        }));
        assert_eq!(receiver.recv().await, Some(()));
        drop(worker);
        assert_eq!(receiver.recv().await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_monitor_cancels_an_in_progress_connection() {
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let worker = Worker(tokio::spawn(async move {
            let _ = reconnect(|| {
                let _ = sender.send(());
                let pending = sender.clone();
                async move {
                    let _pending = pending;
                    std::future::pending().await
                }
            })
            .await;
        }));
        assert_eq!(receiver.recv().await, Some(()));
        drop(worker);
        assert_eq!(receiver.recv().await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn monitor_rejects_authentication_protocol_and_channel_failures() {
        let mut attempts = 0;
        let result = reconnect(|| {
            attempts += 1;
            std::future::ready(sample_failure(
                SampleError::Eof,
                Some(255),
                b"Permission denied (publickey)",
                false,
                false,
            ))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(attempts, 1);
        for (exit, diagnostic, transient) in [
            (255, &b"account unavailable"[..], false),
            (255, &b"Host key verification failed"[..], false),
            (255, &b"Connection reset by peer"[..], true),
            (1, &b""[..], false),
        ] {
            assert_eq!(
                sample_failure(SampleError::Eof, Some(exit), diagnostic, false, false).transient,
                transient
            );
        }
        for error in [
            SampleError::Protocol,
            SampleError::Channel(anyhow::anyhow!("closed")),
        ] {
            assert!(!sample_failure(error, None, &[], true, true).transient);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn sample_requires_pong_and_resets_cpu_baseline_on_reconnect() {
        let mut last = None;
        let mut request = tokio::io::sink();
        let mut first = &b"banner\nAS_PONG\nAS_STAT 100 40 1000 400 4000 500\n"[..];
        let value = read_sample(&mut first, &mut request, &mut last, Instant::now())
            .await
            .ok()
            .unwrap();
        assert!(value["cpu"].is_null());
        let mut second = &b"AS_PONG\nAS_STAT 200 115 1000 300 4000 520\n"[..];
        let value = read_sample(&mut second, &mut request, &mut last, Instant::now())
            .await
            .ok()
            .unwrap();
        assert_eq!(value["cpu"], 25);
        let mut reconnected = &b"AS_PONG\nAS_STAT 300 120 1000 300 4000 520\n"[..];
        let value = read_sample(&mut reconnected, &mut request, &mut None, Instant::now())
            .await
            .ok()
            .unwrap();
        assert!(value["cpu"].is_null());
        let mut invalid = &b"AS_PONG\nAS_STAT invalid\n"[..];
        assert!(matches!(
            read_sample(&mut invalid, &mut request, &mut last, Instant::now()).await,
            Err(SampleError::Protocol)
        ));
    }

    fn channel() -> Channel<Value> {
        Channel::new(|_| Ok(()))
    }
    #[tokio::test]
    async fn local_tunnel_is_exclusive_and_released() -> Result<()> {
        let port = std::net::TcpListener::bind(("127.0.0.1", 0))?
            .local_addr()?
            .port();
        let mut workspace = Workspace::default();
        assert!(workspace.tunnel(port, Some(80), channel()).is_err());
        workspace.target = Some((Device::default(), String::new()));
        assert!(workspace.tunnel(port, Some(0), channel()).is_err());
        workspace.tunnel(port, Some(80), channel())?;
        assert!(workspace.tunnel(port, Some(80), channel()).is_err());
        assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_err());
        workspace.tunnel(port, None, channel())?;
        tokio::task::yield_now().await;
        workspace.tunnel(port, Some(8080), channel())?;
        drop(workspace);
        tokio::task::yield_now().await;
        let _free = std::net::TcpListener::bind(("127.0.0.1", port))?;
        Ok(())
    }
    #[tokio::test]
    #[ignore = "需要明确授权的 Linux SSH 设备"]
    async fn live_linux_sample() -> Result<()> {
        let host = std::env::var("SSH_AS_TEST_HOST")?;
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        let channel = Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                let _ = sender.send(serde_json::from_str::<Value>(&text).unwrap());
            }
            Ok(())
        });
        let mut session = Workspace {
            target: Some((
                Device {
                    name: host.clone(),
                    host,
                    ..Device::default()
                },
                String::new(),
            )),
            ..Default::default()
        };
        session.monitor(Some(channel))?;
        for _ in 0..3 {
            let value = timeout(Duration::from_secs(38), receiver.recv())
                .await?
                .context("采样中断")?;
            ensure!(value["error"].is_null(), "{value}");
            if value["cpu"].is_number() {
                ensure!(
                    value["total"].is_number() && value["capacity"].is_number(),
                    "缺少指标"
                );
                session.monitor(None)?;
                return Ok(());
            }
        }
        anyhow::bail!("未获得完整指标")
    }
    #[test]
    fn cpu_is_computed_between_samples() {
        let mut last = None;
        assert!(parse("banner", &mut last).is_none());
        assert!(parse("AS_STAT 100 40 1000 400 4000 500", &mut last).unwrap()["cpu"].is_null());
        let data = parse("AS_STAT 200 115 1000 300 4000 520", &mut last).unwrap();
        assert_eq!(data["cpu"], 25);
        assert_eq!(data["memory"], 700);
        assert_eq!(data["disk"], 520);
        let full = parse(
            "AS_STAT 300 130 1000 300 4000 520 42 35 600 Ubuntu Linux",
            &mut last,
        )
        .unwrap();
        assert_eq!(full["os"], "Ubuntu Linux");
        assert_eq!(full["tx"], 35);
        assert!(parse("AS_STAT 100 101 1000 300 4000 520", &mut last).is_none());
    }
}

use crate::{ssh, store::Device};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, process::Stdio, time::Duration};
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::{JoinHandle, JoinSet},
    time::timeout,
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
                    let _ = channel.send(json!({"error":e.to_string()}));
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
    let mut cmd = ssh::command(dev, secret, false)?;
    cmd.arg(&dev.host)
        .arg(SAMPLE)
        .stdin(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = ssh::spawn(cmd)?;
    let mut input = BufReader::new(child.stdout.take().unwrap());
    let mut writer = child.stdin.take().context("无法打开采样通道")?;
    let mut last = None;
    let mut delay = 1;
    let mut connected = false;
    loop {
        let start = std::time::Instant::now();
        writer.write_all(b"sample\n").await?;
        let mut latency = None;
        let value = timeout(Duration::from_secs(35), async {
            let mut line = Vec::new();
            for _ in 0..16 {
                use tokio::io::AsyncReadExt;
                line.clear();
                let size = (&mut input).take(2048).read_until(b'\n', &mut line).await?;
                ensure!(size > 0 && size < 2048, "无法读取 Linux 性能指标");
                if line.starts_with(b"AS_PONG") {
                    if connected {
                        latency = Some(start.elapsed().as_millis());
                    }
                    connected = true;
                    continue;
                }
                if let Some(mut value) = parse(&String::from_utf8_lossy(&line), &mut last) {
                    value["latency"] = json!(latency);
                    return Ok(value);
                }
            }
            anyhow::bail!("设备未提供可用指标")
        })
        .await
        .context("指标读取超时")??;
        channel.send(value)?;
        tokio::time::sleep(Duration::from_secs(delay)).await;
        delay = 5;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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

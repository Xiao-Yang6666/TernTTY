use crate::{ssh, store::Device};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
#[cfg(any(windows, target_os = "linux"))]
use std::process::Stdio;
use std::time::Duration;

use tokio::{
    io::{AsyncRead, AsyncReadExt},
    time::timeout,
};

const INSPECT: &str = include_str!("observe_linux.sh");
#[cfg(windows)]
const WINDOWS: &str = include_str!("observe_windows.ps1");
async fn bounded(mut input: impl AsyncRead + Unpin, limit: usize) -> Result<String> {
    let mut buf = Vec::new();
    (&mut input)
        .take(limit as u64 + 1)
        .read_to_end(&mut buf)
        .await?;
    ensure!(buf.len() <= limit, "采样超过上限，未能获得完整报告");
    Ok(String::from_utf8_lossy(&buf).into_owned())
}
pub(crate) async fn run(
    cmd: impl Into<ssh::PreparedCommand>,
    seconds: u64,
) -> Result<(String, String, i32)> {
    run_input(cmd, seconds, None).await
}
pub(crate) async fn run_input(
    cmd: impl Into<ssh::PreparedCommand>,
    seconds: u64,
    input: Option<Vec<u8>>,
) -> Result<(String, String, i32)> {
    let mut cmd = cmd.into();
    if input.is_some() {
        cmd.stdin(std::process::Stdio::piped());
    }
    let mut child = ssh::spawn(cmd)?;
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    timeout(Duration::from_secs(seconds), async {
        if let Some(input) = input {
            use tokio::io::AsyncWriteExt;
            let mut stdin = child.stdin.take().context("缺少 SSH 输入流")?;
            stdin.write_all(&input).await?;
            stdin.shutdown().await?;
        }
        let (out, err, status) =
            tokio::try_join!(bounded(out, 2 * 1024 * 1024), bounded(err, 32768), async {
                Ok::<_, anyhow::Error>(child.wait().await?)
            })?;
        Ok((out, err, status.code().unwrap_or(-1)))
    })
    .await
    .context("检查超时，未收到完整结果")?
}

// Keep unrelated shell startup output out of the plugin's input.
fn events(raw: &str, local: bool, hours: u32) -> Result<Value> {
    let mut lines = Vec::new();
    for line in raw.lines() {
        if lines.is_empty() && !line.starts_with("TERN_NOW ") {
            continue;
        }
        if line.len() > 512 {
            continue;
        }
        if line == "TERN_END" {
            lines.push(line);
            break;
        }
        if matches!(
            line.split_ascii_whitespace().next(),
            Some(
                "TERN_NOW"
                    | "SOURCE"
                    | "LIMIT"
                    | "AUTH"
                    | "FILEAUTH"
                    | "WIN"
                    | "WEB"
                    | "SERVICE"
                    | "THREAT"
                    | "MISSING"
            )
        ) {
            lines.push(line);
        }
    }
    ensure!(lines.last() == Some(&"TERN_END"), "采样未完成");
    Ok(json!({"events":lines.join("\n"),"local":local,"hours":hours}))
}

pub async fn remote(dev: &Device, secret: &str, hours: u32) -> Result<Value> {
    let mut cmd = ssh::command(dev, secret, false)?;
    cmd.arg(&dev.host).arg(INSPECT.replace("\r\n", "\n"));
    let (out, err, status) = run(cmd, 45).await?;
    if status == 255 {
        let cause = err.to_ascii_lowercase();
        if cause.contains("timed out") {
            anyhow::bail!("SSH 连接超时，检查未完成")
        }
        if cause.contains("permission denied") {
            anyhow::bail!("日志检查的独立 SSH 连接未通过认证")
        }
        anyhow::bail!("无法建立日志检查所需的独立 SSH 连接")
    }
    ensure!(
        status == 0,
        "无法读取设备日志，请确认 SSH 连接及 Linux 环境"
    );
    events(&out, false, hours)
}
#[cfg(target_os = "linux")]
pub async fn local(hours: u32) -> Result<Value> {
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(INSPECT.replace("\r\n", "\n"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let (out, _, status) = run(cmd, 45).await?;
    ensure!(status == 0, "本机日志读取失败");
    events(&out, true, hours)
}
#[cfg(target_os = "macos")]
pub async fn local(_: u32) -> Result<Value> {
    anyhow::bail!("本机日志插件暂不支持 macOS")
}
#[cfg(windows)]
pub async fn local(hours: u32) -> Result<Value> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new(
        ssh::executable()
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("WindowsPowerShell/v1.0/powershell.exe"),
    );
    cmd.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS,
    ])
    .creation_flags(ssh::NO_WINDOW)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let (out, _, status) = run(cmd, 30).await?;
    ensure!(status == 0, "本机日志读取失败");
    events(&out, true, hours)
}

fn safe_path(path: &str) -> Result<String> {
    ensure!(
        path.len() <= 1024
            && path.starts_with('/')
            && !path.chars().any(char::is_control)
            && path
                .split('/')
                .skip(1)
                .all(|s| !matches!(s, "" | "." | "..")),
        "请指定具体的绝对路径，不支持全盘扫描"
    );
    ensure!(
        !matches!(path.split('/').nth(1), Some("proc" | "sys" | "dev")),
        "不支持虚拟文件系统"
    );
    Ok(format!("'{}'", path.replace('\'', "'\\''")))
}

pub async fn scan(dev: &Device, secret: &str, path: &str) -> Result<Value> {
    let quoted = safe_path(path)?;
    let mut cmd = ssh::command(dev, secret, false)?;
    let script = format!(
        "export LC_ALL=C PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; test ! -L {quoted} || exit 3; exec timeout 180 clamscan --recursive --infected --cross-fs=no --follow-dir-symlinks=0 --follow-file-symlinks=0 {quoted}"
    );
    cmd.arg(&dev.host).arg(script);
    let (out, err, status) = run(cmd, 205).await?;
    Ok(json!({"op":"scan","at":crate::store::now(),"out":out,"err":err,"code":status}))
}

pub async fn probe(dev: &Device, secret: &str) -> Result<Value> {
    let mut cmd = ssh::command(dev, secret, false)?;
    cmd.arg(&dev.host).arg("export LC_ALL=C PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; exec clamscan --version");
    let (out, _, code) = run(cmd, 30).await?;
    ensure!(code != 255, "SSH 连接异常，无法检查引擎");
    let version = out
        .lines()
        .find(|line| line.starts_with("ClamAV "))
        .unwrap_or_default();
    Ok(json!({"op":"probe","code":code,"out":version.chars().take(200).collect::<String>()}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn log_boundaries() -> Result<()> {
        let v = events(
            "banner\nTERN_NOW 123\nnoise\nSOURCE Windows\nTERN_END\ntrailer",
            true,
            1,
        )?;
        assert_eq!(v["events"], "TERN_NOW 123\nSOURCE Windows\nTERN_END");
        assert!(events("TERN_NOW 123", false, 1).is_err());
        Ok(())
    }
    #[test]
    fn scan_input_validation() -> Result<()> {
        for path in ["/", "/dev", "/var/..", "/a\nb", "tmp"] {
            assert!(safe_path(path).is_err())
        }
        assert_eq!(safe_path("/a'b")?, r#"'/a'\''b'"#);
        Ok(())
    }
}

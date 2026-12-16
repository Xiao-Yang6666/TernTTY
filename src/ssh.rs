use crate::store::{Auth, Device, protect};
use anyhow::{Context, Result, ensure};
use std::{
    path::PathBuf,
    process::{Command, Stdio},
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncReadExt};

#[cfg(unix)]
pub fn executable() -> PathBuf {
    "/usr/bin/ssh".into()
}
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
pub const NO_WINDOW: u32 = 0x08000000;
#[cfg(windows)]
pub fn executable() -> PathBuf {
    PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
        .join("System32/OpenSSH/ssh.exe")
}

pub fn interactive(dev: &Device, secret: &str, tmux: bool) -> Result<Command> {
    let mut cmd = command(dev, secret, true)?;
    cmd.arg(&dev.host);
    if tmux {
        cmd.arg("tmux new-session -A -s terntty");
    }
    Ok(cmd)
}

pub fn command(dev: &Device, secret: &str, interactive: bool) -> Result<Command> {
    dev.validate()?;
    let program = executable();
    ensure!(
        program.is_file(),
        "找不到 OpenSSH 客户端。Windows 请在设置的可选功能中安装 OpenSSH 客户端，Linux 请安装 openssh-client，macOS 请检查系统 SSH 组件。"
    );
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(NO_WINDOW);
    cmd.args([
        "-o",
        &format!("ConnectTimeout={}", dev.timeout),
        "-o",
        &format!("ServerAliveInterval={}", dev.keepalive),
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "PermitLocalCommand=no",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ForwardX11=no",
        "-o",
        "EscapeChar=none",
    ]);
    if interactive {
        cmd.args(["-tt", "-o", "StrictHostKeyChecking=ask"]);
    } else {
        cmd.args([
            "-T",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "RemoteCommand=none",
            "-o",
            "RequestTTY=no",
        ]);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if secret.is_empty() {
            cmd.args(["-o", "BatchMode=yes"]);
        }
    }
    match dev.auth {
        Auth::Config => {}
        Auth::Password => {
            cmd.args([
                "-o",
                "PreferredAuthentications=password",
                "-o",
                "PasswordAuthentication=yes",
                "-o",
                "PubkeyAuthentication=no",
            ]);
        }
        Auth::Key => {
            cmd.args([
                "-o",
                "PreferredAuthentications=publickey",
                "-o",
                "PubkeyAuthentication=yes",
                "-o",
                "IdentitiesOnly=yes",
                "-o",
                "IdentityAgent=none",
            ]);
        }
        Auth::Agent => {
            cmd.args([
                "-o",
                "PreferredAuthentications=publickey",
                "-o",
                "PubkeyAuthentication=yes",
                "-o",
                "IdentityFile=none",
                "-o",
                "IdentitiesOnly=no",
            ]);
        }
    }
    if !secret.is_empty() {
        cmd.env("SSH_AS_ASKPASS", secret)
            .env("SSH_ASKPASS", std::env::current_exe()?)
            .env("SSH_ASKPASS_REQUIRE", "force");
        #[cfg(windows)]
        cmd.env("DISPLAY", "ssh-as:0");
        cmd.args(["-o", "NumberOfPasswordPrompts=1"]);
    }
    if dev.port != 0 {
        cmd.arg("-p").arg(dev.port.to_string());
    }
    if !dev.user.is_empty() {
        cmd.arg("-l").arg(&dev.user);
    }
    if !dev.key.is_empty() {
        cmd.arg("-i").arg(&dev.key);
    }
    if !dev.jump.is_empty() {
        cmd.arg("-J").arg(&dev.jump);
    }
    Ok(cmd)
}

pub fn askpass() -> bool {
    let Ok(value) = std::env::var("SSH_AS_ASKPASS") else {
        return false;
    };
    let prompt = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    let normalized = prompt.to_ascii_lowercase();
    if (normalized.contains("password") || normalized.contains("passphrase"))
        && !normalized.contains("yes/no")
    {
        if let Ok(password) = protect(&value, false) {
            println!("{password}");
        }
    } else if prompt.contains("yes/no") {
        #[cfg(target_os = "linux")]
        if Command::new("/usr/bin/zenity")
            .args([
                "--question",
                "--default-cancel",
                "--no-markup",
                "--title=TernTTY",
                "--text",
                &prompt,
            ])
            .status()
            .is_ok_and(|s| s.success())
        {
            println!("yes");
        }
        #[cfg(target_os = "macos")]
        if Command::new("/usr/bin/osascript")
            .args([
                "-e", "on run argv",
                "-e", r#"display dialog (item 1 of argv) buttons {"Cancel","OK"} default button "Cancel" cancel button "Cancel""#,
                "-e", "end run", "--", &prompt,
            ])
            .stdout(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
        {
            println!("yes");
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::WindowsAndMessaging::*;
            let text: Vec<u16> = prompt.encode_utf16().chain([0]).collect();
            let title: Vec<u16> = "TernTTY · 确认主机指纹".encode_utf16().chain([0]).collect();
            if unsafe {
                MessageBoxW(
                    std::ptr::null_mut(),
                    text.as_ptr(),
                    title.as_ptr(),
                    MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
                )
            } == IDYES
            {
                println!("yes");
            }
        }
    }
    true
}

pub fn spawn(cmd: Command) -> Result<tokio::process::Child> {
    tokio::process::Command::from(cmd)
        .kill_on_drop(true)
        .spawn()
        .context("无法启动系统 OpenSSH")
}

async fn limited(mut stream: impl AsyncRead + Unpin) -> Result<(String, bool)> {
    let mut output = Vec::new();
    let mut chunk = [0; 8192];
    let mut truncated = false;
    loop {
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            break;
        }
        let len = count.min(65536 - output.len());
        output.extend_from_slice(&chunk[..len]);
        truncated |= len < count;
    }
    Ok((String::from_utf8_lossy(&output).into_owned(), truncated))
}
pub async fn exec(dev: &Device, secret: &str, line: &str) -> Result<serde_json::Value> {
    crate::policy::classify(line)?;
    let normalized = crate::policy::docker_query(line);
    let line = normalized.as_ref().map_or(line, |(_, q)| q.as_str());
    let mut cmd = command(dev, secret, false)?;
    let (program, args) = line.split_once(' ').unwrap_or((line, ""));
    let path = match program {
        "pwd" | "ls" | "uname" | "hostname" | "date" | "df" | "ps" => "/bin",
        _ => "/usr/bin",
    };
    let command = if program == "systemctl" {
        format!("/usr/bin/systemctl --no-pager --no-ask-password {args}")
    } else {
        format!("{path}/{program} {args}")
    };
    cmd.arg(&dev.host).arg(command);
    let mut child = spawn(cmd)?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    tokio::time::timeout(Duration::from_secs(35),async {
        let (out,err,status)=tokio::join!(limited(stdout),limited(stderr),child.wait());
        let (stdout,trunc_out)=out?;
        let (stderr,trunc_err)=err?;
        let code=status?.code().unwrap_or(-1);
        ensure!(code!=255,"SSH 连接失败，先通过终端核对指纹和认证配置。{stderr}");
        Ok(serde_json::json!({"stdout":stdout,"stderr":stderr,"exitCode":code,"truncated":trunc_out||trunc_err}))
    }).await.context("SSH 执行超时，远端状态待核对")?
}

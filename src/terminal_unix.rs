pub use crate::ssh::TmuxSpec;
use crate::{ssh, store::Device, workspace::Workspace};
use anyhow::{Result, ensure};
use std::{
    fs::File,
    io::{Read, Write},
    os::unix::{
        io::{AsRawFd, FromRawFd},
        process::CommandExt,
    },
    process::Command,
    sync::mpsc,
    thread,
};
use tauri::ipc::{Channel, Response};

pub struct Session {
    pub workspace: Workspace,
    master: File,
    input: mpsc::Sender<Vec<u8>>,
    pid: i32,
    guard: Option<ssh::PipeGuard>,
}
fn size(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_col: cols.max(1),
        ws_row: rows.max(1),
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}
impl Session {
    pub fn write(&self, data: Vec<u8>) -> Result<()> {
        self.input.send(data)?;
        Ok(())
    }
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size(cols, rows)) } < 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(())
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.guard.take();
        unsafe {
            libc::kill(-self.pid, libc::SIGHUP);
        }
    }
}
pub fn start(
    device: Option<(Device, String)>,
    wsl: bool,
    _prompt: &str,
    [cols, rows]: [u16; 2],
    tmux: impl Into<TmuxSpec>,
    output: Channel<Response>,
    done: impl FnOnce(i32) + Send + 'static,
) -> Result<Session> {
    ensure!(!wsl, "WSL 仅适用于 Windows");
    let cmd = if let Some((dev, secret)) = &device {
        ssh::interactive(dev, secret, tmux)?
    } else {
        let mut c = Command::new(std::env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()));
        c.arg("-l");
        if let Some(home) = dirs::home_dir() {
            c.current_dir(home);
        }
        c.into()
    };
    start_command(device, cmd, [cols, rows], output, done)
}

pub fn start_command(
    device: Option<(Device, String)>,
    cmd: impl Into<ssh::PreparedCommand>,
    [cols, rows]: [u16; 2],
    output: Channel<Response>,
    done: impl FnOnce(i32) + Send + 'static,
) -> Result<Session> {
    let (mut cmd, guard) = cmd.into().into_parts();
    let (mut m, mut s) = (-1, -1);
    // Linux declares the initial window size const; macOS takes a mutable pointer.
    #[cfg(target_os = "linux")]
    let winsize = &size(cols, rows);
    #[cfg(target_os = "macos")]
    let winsize = &mut size(cols, rows);
    let (master, slave) = unsafe {
        if libc::openpty(
            &mut m,
            &mut s,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            winsize,
        ) < 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        let pair = (File::from_raw_fd(m), File::from_raw_fd(s));
        for fd in [m, s] {
            if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        pair
    };
    let mut reader = master.try_clone()?;
    let mut writer = master.try_clone()?;
    cmd.env("TERM", "xterm-256color")
        .env("COLORTERM", "truecolor")
        .stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(slave);
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn()?;
    let pid = child.id() as i32;
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || {
        while let Ok(data) = rx.recv() {
            if writer.write_all(&data).is_err() {
                break;
            }
        }
    });
    thread::spawn(move || {
        let mut buf = [0; 16384];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || output.send(Response::new(buf[..n].to_vec())).is_err() {
                break;
            }
        }
    });
    thread::spawn(move || {
        let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(-1);
        done(code)
    });
    let mut workspace = Workspace::default();
    workspace.target = device;
    Ok(Session {
        workspace,
        master,
        input: tx,
        pid,
        guard,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_command_exits_through_the_terminal_callback() -> Result<()> {
        let (send, receive) = mpsc::channel();
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exit 0"]);
        let _session = start_command(
            None,
            command,
            [80, 24],
            Channel::new(|_| Ok(())),
            move |code| {
                let _ = send.send(code);
            },
        )?;
        assert_eq!(receive.recv_timeout(std::time::Duration::from_secs(10))?, 0);
        Ok(())
    }
}

pub use crate::ssh::TmuxSpec;
use crate::{ssh, store::Device};
use anyhow::{Result, ensure};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    process::Command,
    ptr::{null, null_mut},
    sync::mpsc,
};
use tauri::ipc::{Channel, Response};
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{Console::*, Pipes::CreatePipe, Threading::*},
};

fn pipe() -> Result<(File, File)> {
    let (mut reader, mut writer) = (null_mut(), null_mut());
    unsafe {
        if CreatePipe(&mut reader, &mut writer, null(), 0) == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok((File::from_raw_handle(reader), File::from_raw_handle(writer)))
    }
}
fn size(cols: u16, rows: u16) -> COORD {
    COORD {
        X: cols.clamp(2, 800) as i16,
        Y: rows.clamp(2, 500) as i16,
    }
}

struct Console(HPCON);
impl Drop for Console {
    fn drop(&mut self) {
        unsafe { ClosePseudoConsole(self.0) }
    }
}
pub struct Session {
    pub workspace: crate::workspace::Workspace,
    console: Console,
    input: mpsc::Sender<Vec<u8>>,
    child: OwnedHandle,
    guard: Option<ssh::PipeGuard>,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.guard.take();
        unsafe {
            TerminateProcess(self.child.as_raw_handle(), 0);
        }
    }
}
impl Session {
    pub fn write(&self, data: Vec<u8>) -> Result<()> {
        self.input.send(data)?;
        Ok(())
    }
    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        ensure!(
            unsafe { ResizePseudoConsole(self.console.0, size(cols, rows)) } >= 0,
            "终端已断开"
        );
        Ok(())
    }
}

fn launch(cmd: Command, handle: HPCON) -> Result<OwnedHandle> {
    let mut line = Vec::new();
    for part in std::iter::once(cmd.get_program()).chain(cmd.get_args()) {
        if !line.is_empty() {
            line.push(32)
        }
        line.push(34);
        let mut trailing = 0;
        for ch in part.encode_wide() {
            ensure!(ch != 34 && ch != 0, "启动参数包含非法字符");
            trailing = if ch == 92 { trailing + 1 } else { 0 };
            line.push(ch)
        }
        line.extend(std::iter::repeat_n(92, trailing));
        line.push(34);
    }
    line.push(0);
    let mut env: BTreeMap<_, _> = std::env::vars_os().collect();
    for (key, value) in cmd.get_envs() {
        if let Some(value) = value {
            env.insert(key.to_owned(), value.to_owned());
        }
    }
    env.insert("TERM".into(), "xterm-256color".into());
    let mut block = vec![];
    for (key, value) in env {
        block.extend(
            key.encode_wide()
                .chain([61])
                .chain(value.encode_wide())
                .chain([0]),
        );
    }
    block.push(0);
    unsafe {
        let mut bytes = 0;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes);
        let mut attributes = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list = attributes.as_mut_ptr().cast();
        ensure!(
            InitializeProcThreadAttributeList(list, 1, 0, &mut bytes) != 0,
            "无法初始化 ConPTY"
        );
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.lpAttributeList = list;
        let mut proc = PROCESS_INFORMATION::default();
        let started = UpdateProcThreadAttribute(
            list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            handle as *const _,
            size_of::<HPCON>(),
            null_mut(),
            null(),
        ) != 0
            && CreateProcessW(
                null(),
                line.as_mut_ptr(),
                null(),
                null(),
                0,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
                block.as_ptr().cast(),
                null(),
                &startup.StartupInfo,
                &mut proc,
            ) != 0;
        let error = std::io::Error::last_os_error();
        DeleteProcThreadAttributeList(list);
        if !started {
            return Err(error.into());
        }
        CloseHandle(proc.hThread);
        Ok(OwnedHandle::from_raw_handle(proc.hProcess))
    }
}

pub fn start(
    device: Option<(Device, String)>,
    wsl: bool,
    prompt: &str,
    [cols, rows]: [u16; 2],
    tmux: impl Into<TmuxSpec>,
    output: Channel<Response>,
    done: impl FnOnce(i32) + Send + 'static,
) -> Result<Session> {
    let cmd: ssh::PreparedCommand = if let Some((dev, secret)) = &device {
        ssh::interactive(dev, secret, tmux)?
    } else if wsl {
        let path = ssh::executable()
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("wsl.exe");
        ensure!(path.is_file(), "本机没有安装 WSL");
        Command::new(path).into()
    } else {
        let mut cmd = Command::new(
            ssh::executable()
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("WindowsPowerShell/v1.0/powershell.exe"),
        );
        cmd.arg("-NoLogo");
        // Only pre-defined local functions, never apply package code or edit a profile.
        let body = match prompt {
            "compact" => Some(
                "function global:prompt { $ok=$?; $p=Split-Path -Leaf $pwd.Path; if(!$p){$p=$pwd.Path}; Write-Host $p -ForegroundColor Cyan -NoNewline; if(!$ok){Write-Host ' !' -ForegroundColor Red -NoNewline}; ' ❯ ' }",
            ),
            "clock" => Some(
                "function global:prompt { $ok=$?; Write-Host (Get-Date -Format 'HH:mm') -ForegroundColor DarkGray -NoNewline; Write-Host ('  '+$pwd.Path) -ForegroundColor Cyan -NoNewline; if(!$ok){Write-Host ' !' -ForegroundColor Red -NoNewline}; ' ❯ ' }",
            ),
            _ => None,
        };
        if let Some(body) = body {
            cmd.args(["-NoExit", "-Command", body]);
        }
        cmd.into()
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
    let (cmd, guard) = cmd.into().into_parts();
    let (input, mut writer) = pipe()?;
    let (mut reader, output_pipe) = pipe()?;
    let mut handle = 0;
    ensure!(
        unsafe {
            CreatePseudoConsole(
                size(cols, rows),
                input.as_raw_handle(),
                output_pipe.as_raw_handle(),
                0,
                &mut handle,
            )
        } >= 0,
        "需要支持 ConPTY 的 Windows 10/11"
    );
    let console = Console(handle);
    drop(input);
    drop(output_pipe);
    let child = launch(cmd, handle)?;
    let monitor = match child.try_clone() {
        Ok(monitor) => monitor,
        Err(error) => {
            unsafe { TerminateProcess(child.as_raw_handle(), 0) };
            return Err(error.into());
        }
    };
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        while let Ok(bytes) = rx.recv() {
            if writer.write_all(&bytes).is_err() {
                break;
            }
        }
    });
    std::thread::spawn(move || {
        let mut bytes = [0u8; 16384];
        while let Ok(n) = reader.read(&mut bytes) {
            if n == 0 {
                break;
            }
            let _ = output.send(Response::new(bytes[..n].to_vec()));
        }
    });
    std::thread::spawn(move || {
        unsafe {
            WaitForSingleObject(monitor.as_raw_handle(), INFINITE);
        }
        let mut code = 0;
        unsafe {
            GetExitCodeProcess(monitor.as_raw_handle(), &mut code);
        }
        done(code as i32);
    });
    let mut workspace = crate::workspace::Workspace::default();
    workspace.target = device;
    Ok(Session {
        workspace,
        console,
        input: tx,
        child,
        guard,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_command_exits_through_the_terminal_callback() -> Result<()> {
        let (send, receive) = mpsc::channel();
        let mut command = Command::new(std::env::current_exe()?);
        command.arg("--list");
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

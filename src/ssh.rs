use crate::store::{Auth, Device, protect};
use anyhow::{Context, Result, ensure};
use std::{
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

/// Owns the local askpass endpoint. Dropping it cancels the listener and
/// causes its worker to remove the endpoint from the registry.
pub struct PipeGuard {
    state: Arc<PipeState>,
}

struct PipeState {
    endpoint: String,
    cancelled: AtomicBool,
}

impl Drop for PipeGuard {
    fn drop(&mut self) {
        self.state.cancelled.store(true, Ordering::Release);
    }
}

pub struct PreparedCommand {
    cmd: Command,
    guard: Option<PipeGuard>,
}

impl PreparedCommand {
    pub fn into_parts(self) -> (Command, Option<PipeGuard>) {
        (self.cmd, self.guard)
    }
}

impl From<Command> for PreparedCommand {
    fn from(cmd: Command) -> Self {
        Self { cmd, guard: None }
    }
}

impl std::ops::Deref for PreparedCommand {
    type Target = Command;

    fn deref(&self) -> &Self::Target {
        &self.cmd
    }
}

impl std::ops::DerefMut for PreparedCommand {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.cmd
    }
}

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

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TmuxSpec {
    pub enabled: bool,
    pub key: Option<String>,
}

impl From<bool> for TmuxSpec {
    fn from(enabled: bool) -> Self {
        Self { enabled, key: None }
    }
}

pub fn interactive(
    dev: &Device,
    secret: &str,
    tmux: impl Into<TmuxSpec>,
) -> Result<PreparedCommand> {
    let tmux = tmux.into().session_name(&dev.id)?;
    let mut cmd = command(dev, secret, true)?;
    cmd.arg(&dev.host);
    if let Some(name) = tmux {
        cmd.arg(format!("tmux new-session -A -s {name}"));
    }
    Ok(cmd)
}

pub fn command(dev: &Device, secret: &str, interactive: bool) -> Result<PreparedCommand> {
    dev.validate()?;
    let use_secret = !secret.is_empty() && dev.auth != Auth::Agent;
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
        if !use_secret {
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
    let guard = if use_secret {
        // Never pass plaintext or DPAPI ciphertext in child env/argv (same-user
        // processes can read environment blocks). Only a one-shot local pipe
        // endpoint path is passed; the ciphertext is written into that pipe
        // once and then the server handle is permanently closed.
        let guard = secret_pipe::attach(&mut cmd, secret)?;
        cmd.args(["-o", "NumberOfPasswordPrompts=1"]);
        Some(guard)
    } else {
        None
    };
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
    Ok(PreparedCommand { cmd, guard })
}

impl TmuxSpec {
    fn session_name(self, device_id: &str) -> Result<Option<String>> {
        if !self.enabled {
            return Ok(None);
        }
        let key = self.key.unwrap_or_else(crate::store::uid);
        ensure!(
            (1..=32).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_hexdigit()),
            "tmux pane key 无效"
        );
        let digest = ring::digest::digest(&ring::digest::SHA256, device_id.as_bytes());
        let hash: String = digest.as_ref()[..8]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(Some(format!("terntty-{hash}-{key}")))
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PromptKind {
    Secret,
    HostConfirm,
    Ignore,
}

fn classify_prompt(prompt: &str) -> PromptKind {
    let normalized = prompt.to_ascii_lowercase();
    if normalized.contains("yes/no") {
        PromptKind::HostConfirm
    } else if normalized.contains("password") || normalized.contains("passphrase") {
        PromptKind::Secret
    } else {
        PromptKind::Ignore
    }
}

pub fn askpass() -> bool {
    if std::env::var_os(secret_pipe::ENDPOINT_ENV).is_none() {
        return false;
    }
    let prompt = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
    match classify_prompt(&prompt) {
        PromptKind::Secret => {
            if let Ok(ciphertext) = secret_pipe::read_once_from_env()
                && let Ok(password) = protect(&ciphertext, false)
            {
                let password = zeroize::Zeroizing::new(password);
                let mut stdout = std::io::stdout().lock();
                let _ = writeln!(stdout, "{}", password.as_str());
                let _ = stdout.flush();
            }
        }
        PromptKind::HostConfirm => confirm_host_prompt(&prompt),
        PromptKind::Ignore => {}
    }
    true
}

fn confirm_host_prompt(prompt: &str) {
    #[cfg(target_os = "linux")]
    if Command::new("/usr/bin/zenity")
        .args([
            "--question",
            "--default-cancel",
            "--no-markup",
            "--title=TernTTY",
            "--text",
            prompt,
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
            "-e", "end run", "--", prompt,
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

pub struct GuardedChild {
    child: tokio::process::Child,
    guard: Option<PipeGuard>,
}

impl std::ops::Deref for GuardedChild {
    type Target = tokio::process::Child;

    fn deref(&self) -> &Self::Target {
        &self.child
    }
}

impl std::ops::DerefMut for GuardedChild {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.child
    }
}

impl GuardedChild {
    pub async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        let status = self.child.wait().await;
        self.guard.take();
        status
    }
}

pub fn spawn(command: impl Into<PreparedCommand>) -> Result<GuardedChild> {
    let prepared = command.into();
    let (cmd, guard) = prepared.into_parts();
    let child = tokio::process::Command::from(cmd)
        .kill_on_drop(true)
        .spawn()
        .context("无法启动系统 OpenSSH")?;
    Ok(GuardedChild { child, guard })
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
    // Replacement characters can expand invalid UTF-8 beyond the byte cap.
    let mut text = String::from_utf8_lossy(&output).into_owned();
    if text.len() > 65536 {
        text.truncate(text.floor_char_boundary(65536));
        truncated = true;
    }
    Ok((text, truncated))
}
fn remote_command(line: &str) -> Result<String> {
    use crate::policy::QueryPlan;
    match crate::policy::parse_query(line)? {
        Some(QueryPlan::File(_)) => anyhow::bail!("文件查询必须通过受限文件通道执行"),
        Some(QueryPlan::System { program, args, .. }) => {
            let args = args
                .iter()
                .map(|arg| shell_quote(arg))
                .collect::<Vec<_>>()
                .join(" ");
            return Ok(match program {
                "journalctl" => format!("/usr/bin/journalctl {args}"),
                "ss" => system_with_sbin("/usr/sbin/ss", "/usr/bin/ss", &args),
                "ip" => system_with_sbin("/usr/sbin/ip", "/usr/bin/ip", &args),
                _ => anyhow::bail!("不支持的系统模板程序"),
            });
        }
        None => crate::policy::classify(line)?,
    };
    let normalized = crate::policy::docker_query(line);
    let line = normalized.as_ref().map_or(line, |(_, q)| q.as_str());
    let (program, args) = line.split_once(' ').unwrap_or((line, ""));
    let path = match program {
        "pwd" | "ls" | "uname" | "hostname" | "date" | "df" | "ps" => "/bin",
        _ => "/usr/bin",
    };
    Ok(if program == "systemctl" {
        format!("/usr/bin/systemctl --no-pager --no-ask-password {args}")
    } else {
        format!("{path}/{program} {args}")
    })
}

fn system_with_sbin(sbin: &str, bin: &str, args: &str) -> String {
    format!("if test -x {sbin}; then exec {sbin} {args}; else exec {bin} {args}; fi")
}

pub async fn exec(dev: &Device, secret: &str, line: &str) -> Result<serde_json::Value> {
    let remote = remote_command(line)?;
    let mut cmd = command(dev, secret, false)?;
    cmd.arg(&dev.host).arg(remote);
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

fn shell_script(command: &str, cwd: Option<&str>) -> String {
    let mut script = String::new();
    if let Some(dir) = cwd {
        let path = if dir.starts_with('/') {
            dir.to_owned()
        } else {
            format!("./{dir}")
        };
        script.push_str(&format!("CDPATH='' cd {} || exit 1\n", shell_quote(&path)));
    }
    script.push_str(command);
    script.push('\n');
    script
}

pub fn shell_timed_out() -> serde_json::Value {
    serde_json::json!({"stdout":"","stderr":"","exitCode":null,"truncated":true,
        "timedOut":true,"message":"操作超时，远端执行状态未知"})
}

pub async fn run_shell(
    dev: &Device,
    secret: &str,
    command_text: &str,
    cwd: Option<&str>,
    timeout_secs: u64,
) -> Result<serde_json::Value> {
    let script = shell_script(command_text, cwd);
    let mut cmd = command(dev, secret, false)?;
    cmd.stdin(Stdio::piped()).arg(&dev.host).arg("sh -s");
    let mut child = spawn(cmd)?;
    let mut input = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let run = async {
        let send = async move { input.write_all(script.as_bytes()).await };
        let (sent, out, err, status) =
            tokio::join!(send, limited(stdout), limited(stderr), child.wait());
        let code = status?.code().unwrap_or(-1);
        if code == 0 {
            sent.context("脚本发送失败")?;
        }
        let (stdout, a) = out?;
        let (stderr, b) = err?;
        Ok(
            serde_json::json!({"stdout":stdout,"stderr":stderr,"exitCode":code,"truncated":a||b,"timedOut":false}),
        )
    };
    shell_deadline(timeout_secs, run).await
}

async fn shell_deadline(
    timeout_secs: u64,
    run: impl std::future::Future<Output = Result<serde_json::Value>>,
) -> Result<serde_json::Value> {
    tokio::time::timeout(Duration::from_secs(timeout_secs), run)
        .await
        .unwrap_or_else(|_| Ok(shell_timed_out()))
}

#[tokio::test(start_paused = true)]
async fn shell_transport_bounds() -> Result<()> {
    assert_eq!(
        shell_script("pwd", Some("/a'b $(id)")),
        "CDPATH='' cd '/a'\\''b $(id)' || exit 1\npwd\n"
    );
    for size in [65536, 65537] {
        let bytes = vec![b'x'; size];
        let (text, truncated) = limited(bytes.as_slice()).await?;
        assert_eq!(text.len(), 65536);
        assert_eq!(truncated, size > 65536);
    }
    let binary = vec![0xff; 65536];
    let (text, truncated) = limited(binary.as_slice()).await?;
    assert!(truncated && text.len() <= 65536);
    let started = tokio::time::Instant::now();
    let timeout = shell_deadline(5, std::future::pending()).await?;
    assert_eq!(started.elapsed(), Duration::from_secs(5));
    assert_eq!(timeout["timedOut"], true);
    assert!(
        timeout["message"]
            .as_str()
            .unwrap()
            .contains("远端执行状态未知")
    );
    Ok(())
}

fn shell_quote(value: &str) -> String {
    if value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"_./-=".contains(&b))
    {
        value.to_owned()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

// ── Single-use local askpass secret channel ─────────────────────────────────
// OpenSSH and the askpass helper only see an endpoint path in
// their env, never plaintext or DPAPI ciphertext. Ciphertext travels only over
// that endpoint once; after first delivery or TTL expiry the listener/handle
// is closed and any second read fails.
mod secret_pipe {
    use super::{Arc, AtomicBool, Ordering, PipeGuard, PipeState};
    use std::{
        collections::HashSet,
        io,
        sync::{Mutex, OnceLock},
        time::{Duration, Instant},
    };
    use zeroize::Zeroizing;

    #[cfg(test)]
    pub use imp::read_once;
    pub use imp::{ENDPOINT_ENV, attach, read_once_from_env};

    const CHANNEL_TTL: Duration = Duration::from_secs(120);
    const IO_TIMEOUT: Duration = Duration::from_secs(5);
    const MAX_PAYLOAD: usize = 65536;

    fn payload(secret: &str) -> anyhow::Result<Zeroizing<Vec<u8>>> {
        anyhow::ensure!(
            (1..=MAX_PAYLOAD).contains(&secret.len()),
            "askpass 数据长度无效"
        );
        Ok(Zeroizing::new(secret.as_bytes().to_vec()))
    }

    fn decode(bytes: &[u8]) -> anyhow::Result<Zeroizing<String>> {
        anyhow::ensure!(
            (1..=MAX_PAYLOAD).contains(&bytes.len()),
            "askpass 数据长度无效"
        );
        Ok(Zeroizing::new(std::str::from_utf8(bytes)?.to_owned()))
    }

    fn registry() -> &'static Mutex<HashSet<String>> {
        static REGISTRY: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
        REGISTRY.get_or_init(|| Mutex::new(HashSet::new()))
    }

    struct Registration(Arc<PipeState>);

    impl Registration {
        fn new(endpoint: String) -> anyhow::Result<(Self, PipeGuard)> {
            anyhow::ensure!(
                registry().lock().unwrap().insert(endpoint.clone()),
                "askpass 端点已存在"
            );
            let state = Arc::new(PipeState {
                endpoint,
                cancelled: AtomicBool::new(false),
            });
            Ok((Self(state.clone()), PipeGuard { state }))
        }
    }

    impl Drop for Registration {
        fn drop(&mut self) {
            registry().lock().unwrap().remove(&self.0.endpoint);
        }
    }

    impl PipeState {
        fn cancelled(&self) -> bool {
            self.cancelled.load(Ordering::Acquire)
        }

        fn check_deadline(&self, deadline: Instant) -> io::Result<()> {
            if self.cancelled() {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "askpass 已取消"));
            }
            if Instant::now() >= deadline {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "askpass 超时"));
            }
            Ok(())
        }
    }

    #[cfg(test)]
    pub fn is_registered(endpoint: &str) -> bool {
        registry().lock().unwrap().contains(endpoint)
    }

    #[cfg(test)]
    pub fn wait_done(endpoint: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while is_registered(endpoint) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        !is_registered(endpoint)
    }

    #[cfg(windows)]
    mod imp {
        use super::{
            CHANNEL_TTL, IO_TIMEOUT, MAX_PAYLOAD, PipeGuard, PipeState, Registration, decode,
            payload,
        };
        use std::{
            io::{self, Read},
            os::windows::io::FromRawHandle,
            sync::mpsc,
            thread,
            time::{Duration, Instant},
        };
        use windows_sys::Win32::{
            Foundation::{
                CloseHandle, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA,
                ERROR_PIPE_CONNECTED, GENERIC_READ, GetLastError, HANDLE, INVALID_HANDLE_VALUE,
                LocalFree, WAIT_OBJECT_0, WAIT_TIMEOUT,
            },
            Security::{
                EqualSid, GetTokenInformation, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
                TokenUser,
            },
            Storage::FileSystem::{
                CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FlushFileBuffers,
                OPEN_EXISTING, PIPE_ACCESS_OUTBOUND, WriteFile,
            },
            System::{
                IO::{CancelIoEx, CancelSynchronousIo, GetOverlappedResult, OVERLAPPED},
                Pipes::{
                    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe,
                    GetNamedPipeClientProcessId, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
                    PIPE_TYPE_BYTE, PIPE_WAIT,
                },
                Threading::{
                    CreateEventW, GetCurrentProcess, GetCurrentThreadId, OpenProcess,
                    OpenProcessToken, OpenThread, ResetEvent, THREAD_TERMINATE,
                    WaitForSingleObject,
                },
            },
        };
        use zeroize::Zeroizing;

        // Link advapi32 SDDL/SID helpers directly so we don't need to change
        // Cargo.toml feature flags (keeps changes scoped to source files).
        #[link(name = "advapi32")]
        unsafe extern "system" {
            fn ConvertSidToStringSidW(sid: *mut std::ffi::c_void, stringsid: *mut *mut u16) -> i32;
            fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl: *const u16,
                revision: u32,
                sd: *mut *mut std::ffi::c_void,
                size: *mut u32,
            ) -> i32;
        }

        pub const ENDPOINT_ENV: &str = "SSH_ASKPASS_PIPE";
        const PIPE_PREFIX: &str = r"\\.\pipe\terntty-askpass-";

        struct Handle(HANDLE);
        unsafe impl Send for Handle {}
        impl Drop for Handle {
            fn drop(&mut self) {
                if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                    unsafe { CloseHandle(self.0) };
                }
            }
        }

        fn last_err() -> std::io::Error {
            std::io::Error::last_os_error()
        }

        struct UserSecurity {
            sid_ptr: *mut std::ffi::c_void,
            _sid_buf: Vec<usize>,
            sd_ptr: *mut std::ffi::c_void,
        }
        // sid_ptr points inside _sid_buf; address is stable because Vec heap
        // allocation does not move when UserSecurity moves.
        unsafe impl Send for UserSecurity {}
        impl Drop for UserSecurity {
            fn drop(&mut self) {
                if !self.sd_ptr.is_null() {
                    unsafe { LocalFree(self.sd_ptr) };
                }
            }
        }

        fn build_user_security() -> anyhow::Result<UserSecurity> {
            let mut token: HANDLE = std::ptr::null_mut();
            unsafe {
                if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                    return Err(last_err().into());
                }
            }
            let token = Handle(token);
            let mut len = 0u32;
            unsafe {
                GetTokenInformation(token.0, TokenUser, std::ptr::null_mut(), 0, &mut len);
            }
            if len == 0 {
                return Err(last_err().into());
            }
            let mut buf = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
            unsafe {
                if GetTokenInformation(token.0, TokenUser, buf.as_mut_ptr().cast(), len, &mut len)
                    == 0
                {
                    return Err(last_err().into());
                }
            }
            let sid_ptr = unsafe { (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid };
            let mut str_sid: *mut u16 = std::ptr::null_mut();
            let mut sddl = String::from("D:P(A;;GA;;;");
            unsafe {
                if ConvertSidToStringSidW(sid_ptr, &mut str_sid) == 0 {
                    return Err(last_err().into());
                }
                let mut n = 0usize;
                while *str_sid.add(n) != 0 {
                    n += 1;
                }
                let sid_u16 = std::slice::from_raw_parts(str_sid, n);
                sddl.push_str(&String::from_utf16_lossy(sid_u16));
                LocalFree(str_sid.cast());
            }
            sddl.push_str("))");
            let wide: Vec<u16> = sddl.encode_utf16().chain([0]).collect();
            let mut sd_ptr = std::ptr::null_mut();
            unsafe {
                if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    wide.as_ptr(),
                    1,
                    &mut sd_ptr,
                    std::ptr::null_mut(),
                ) == 0
                {
                    return Err(last_err().into());
                }
            }
            Ok(UserSecurity {
                sid_ptr,
                _sid_buf: buf,
                sd_ptr,
            })
        }

        fn client_is_same_user(pipe: HANDLE, sec: &UserSecurity) -> bool {
            let mut pid = 0u32;
            unsafe {
                if GetNamedPipeClientProcessId(pipe, &mut pid) == 0 || pid == 0 {
                    return false;
                }
            }
            // PROCESS_QUERY_LIMITED_INFORMATION (0x1000)
            let ph = unsafe { OpenProcess(0x1000, 0, pid) };
            if ph.is_null() || ph == INVALID_HANDLE_VALUE {
                return false;
            }
            let ph = Handle(ph);
            let mut token: HANDLE = std::ptr::null_mut();
            unsafe {
                if OpenProcessToken(ph.0, TOKEN_QUERY, &mut token) == 0 {
                    return false;
                }
            }
            let token = Handle(token);
            let mut len = 0u32;
            unsafe {
                GetTokenInformation(token.0, TokenUser, std::ptr::null_mut(), 0, &mut len);
            }
            if len == 0 {
                return false;
            }
            let mut b = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
            unsafe {
                if GetTokenInformation(token.0, TokenUser, b.as_mut_ptr().cast(), len, &mut len)
                    == 0
                {
                    return false;
                }
                let u = &*(b.as_ptr() as *const TOKEN_USER);
                EqualSid(u.User.Sid, sec.sid_ptr) != 0
            }
        }

        struct Overlapped {
            event: Handle,
            ov: OVERLAPPED,
        }
        impl Overlapped {
            fn new() -> std::io::Result<Self> {
                unsafe {
                    let ev = CreateEventW(std::ptr::null(), 1, 0, std::ptr::null());
                    if ev.is_null() || ev == INVALID_HANDLE_VALUE {
                        return Err(last_err());
                    }
                    Ok(Self {
                        event: Handle(ev),
                        ov: OVERLAPPED {
                            hEvent: ev,
                            ..Default::default()
                        },
                    })
                }
            }
            fn begin(&mut self) {
                unsafe { ResetEvent(self.event.0) };
                self.ov.Internal = 0;
                self.ov.InternalHigh = 0;
            }
            fn cancel_and_wait(&self, pipe: HANDLE) {
                unsafe {
                    CancelIoEx(pipe, &self.ov);
                    let mut bytes = 0u32;
                    GetOverlappedResult(pipe, &self.ov, &mut bytes, 1);
                }
            }

            fn complete(
                &self,
                pipe: HANDLE,
                state: &PipeState,
                deadline: Instant,
            ) -> io::Result<u32> {
                loop {
                    if let Err(error) = state.check_deadline(deadline) {
                        self.cancel_and_wait(pipe);
                        return Err(error);
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    let ms = remaining.as_millis().clamp(1, 200) as u32;
                    match unsafe { WaitForSingleObject(self.event.0, ms) } {
                        WAIT_TIMEOUT => {}
                        WAIT_OBJECT_0 => {
                            let mut bytes = 0;
                            if unsafe { GetOverlappedResult(pipe, &self.ov, &mut bytes, 0) } != 0 {
                                return Ok(bytes);
                            }
                            return Err(last_err());
                        }
                        _ => {
                            let error = last_err();
                            self.cancel_and_wait(pipe);
                            return Err(error);
                        }
                    }
                }
            }
        }

        pub fn attach(cmd: &mut std::process::Command, secret: &str) -> anyhow::Result<PipeGuard> {
            let helper = std::env::current_exe()?;
            let ciphertext = payload(secret)?;
            let sec = build_user_security()?;
            let token = format!("{}{}", crate::store::uid(), crate::store::uid());
            let endpoint = format!("{PIPE_PREFIX}{token}");
            let wide: Vec<u16> = endpoint.encode_utf16().chain([0]).collect();
            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sec.sd_ptr,
                bInheritHandle: 0,
            };
            let h = unsafe {
                CreateNamedPipeW(
                    wide.as_ptr(),
                    PIPE_ACCESS_OUTBOUND | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                    1,
                    8192,
                    0,
                    0,
                    &sa,
                )
            };
            if h == INVALID_HANDLE_VALUE {
                return Err(last_err().into());
            }
            let pipe = Handle(h);
            let (registration, guard) = Registration::new(endpoint.clone())?;
            thread::Builder::new()
                .name("askpass-pipe".into())
                .spawn(move || {
                    let _ = serve(&pipe, &sec, &registration.0, &ciphertext);
                    drop(ciphertext);
                    drop(pipe);
                    drop(registration);
                })?;
            cmd.env("SSH_ASKPASS", helper)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env(ENDPOINT_ENV, endpoint)
                .env("DISPLAY", "ssh-as:0");
            Ok(guard)
        }

        fn serve(
            pipe: &Handle,
            sec: &UserSecurity,
            state: &std::sync::Arc<PipeState>,
            data: &[u8],
        ) -> io::Result<()> {
            let deadline = Instant::now() + CHANNEL_TTL;
            let mut connection = Overlapped::new()?;
            loop {
                state.check_deadline(deadline)?;
                connection.begin();
                if unsafe { ConnectNamedPipe(pipe.0, &mut connection.ov) } == 0 {
                    match unsafe { GetLastError() } {
                        ERROR_PIPE_CONNECTED => {}
                        ERROR_IO_PENDING => {
                            connection.complete(pipe.0, state, deadline)?;
                        }
                        ERROR_NO_DATA => {
                            unsafe { DisconnectNamedPipe(pipe.0) };
                            continue;
                        }
                        _ => return Err(last_err()),
                    }
                }
                if client_is_same_user(pipe.0, sec) {
                    write_payload(pipe.0, data, state)?;
                    return flush(pipe.0, state);
                }
                unsafe { DisconnectNamedPipe(pipe.0) };
            }
        }

        fn write_payload(pipe: HANDLE, data: &[u8], state: &PipeState) -> io::Result<()> {
            let deadline = Instant::now() + IO_TIMEOUT;
            let mut write = Overlapped::new()?;
            write_all(data, |remaining| {
                state.check_deadline(deadline)?;
                write.begin();
                let mut written = 0;
                if unsafe {
                    WriteFile(
                        pipe,
                        remaining.as_ptr(),
                        remaining.len() as u32,
                        &mut written,
                        &mut write.ov,
                    )
                } == 0
                {
                    if unsafe { GetLastError() } != ERROR_IO_PENDING {
                        return Err(last_err());
                    }
                    written = write.complete(pipe, state, deadline)?;
                }
                Ok(written as usize)
            })
        }

        fn write_all(
            mut remaining: &[u8],
            mut write: impl FnMut(&[u8]) -> io::Result<usize>,
        ) -> io::Result<()> {
            while !remaining.is_empty() {
                let count = write(remaining)?;
                if count == 0 {
                    return Err(io::ErrorKind::WriteZero.into());
                }
                remaining = &remaining[count..];
            }
            Ok(())
        }

        fn flush(pipe: HANDLE, state: &std::sync::Arc<PipeState>) -> io::Result<()> {
            let deadline = Instant::now() + IO_TIMEOUT;
            state.check_deadline(deadline)?;
            // Only this server thread calls FlushFileBuffers. Keep its handle
            // alive until the watchdog has stopped, including on flush failure.
            let handle = Handle(unsafe { OpenThread(THREAD_TERMINATE, 0, GetCurrentThreadId()) });
            if handle.0.is_null() {
                return Err(last_err());
            }
            let (done, receiver) = mpsc::channel::<()>();
            let watchdog_state = state.clone();
            let watchdog = thread::Builder::new()
                .name("askpass-flush-watchdog".into())
                .spawn(move || {
                    let handle = handle;
                    while let Err(mpsc::RecvTimeoutError::Timeout) =
                        receiver.recv_timeout(Duration::from_millis(50))
                    {
                        if Instant::now() >= deadline || watchdog_state.cancelled() {
                            // Retry to cover the race between checking the deadline
                            // and entering the synchronous Windows call.
                            unsafe { CancelSynchronousIo(handle.0) };
                        }
                    }
                })?;
            let result = if unsafe { FlushFileBuffers(pipe) } == 0 {
                Err(last_err())
            } else {
                Ok(())
            };
            drop(done);
            let _ = watchdog.join();
            result
        }

        fn open_reader(pipe_name: &str) -> anyhow::Result<std::fs::File> {
            let token = pipe_name.strip_prefix(PIPE_PREFIX).unwrap_or_default();
            anyhow::ensure!(
                token.len() == 64 && token.bytes().all(|byte| byte.is_ascii_hexdigit()),
                "无效的 askpass 管道名称"
            );
            let wide: Vec<u16> = pipe_name.encode_utf16().chain([0]).collect();
            let handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ,
                    0,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    0,
                    std::ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                return Err(last_err().into());
            }
            Ok(unsafe { std::fs::File::from_raw_handle(handle) })
        }

        pub fn read_once(pipe_name: &str) -> anyhow::Result<Zeroizing<String>> {
            let mut file = open_reader(pipe_name)?;
            let mut out = Zeroizing::new(Vec::with_capacity(MAX_PAYLOAD));
            let mut chunk = Zeroizing::new([0u8; 4096]);
            loop {
                match file.read(&mut *chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        anyhow::ensure!(out.len() + n <= MAX_PAYLOAD, "askpass 响应过大");
                        out.extend_from_slice(&chunk[..n]);
                    }
                    Err(e)
                        if matches!(
                            e.raw_os_error().map(|c| c as u32),
                            Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA)
                        ) =>
                    {
                        break;
                    }
                    Err(e) => return Err(e.into()),
                }
            }
            decode(&out)
        }

        pub fn read_once_from_env() -> anyhow::Result<Zeroizing<String>> {
            read_once(&std::env::var(ENDPOINT_ENV)?)
        }

        #[cfg(test)]
        mod tests {
            use super::*;

            #[test]
            fn writes_advance_after_short_completions() -> io::Result<()> {
                let mut sizes = Vec::new();
                write_all(&[0; 7], |remaining| {
                    sizes.push(remaining.len());
                    Ok(remaining.len().min(3))
                })?;
                assert_eq!(sizes, [7, 4, 1]);
                let error = write_all(&[0], |_| Ok(0)).unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::WriteZero);
                let error = write_all(&[0], |_| Err(io::ErrorKind::BrokenPipe.into())).unwrap_err();
                assert_eq!(error.kind(), io::ErrorKind::BrokenPipe);
                Ok(())
            }

            #[test]
            fn pending_write_and_flush_deliver_to_slow_reader() -> anyhow::Result<()> {
                let mut cmd = std::process::Command::new("unused");
                let data = "x".repeat(MAX_PAYLOAD);
                let guard = attach(&mut cmd, &data)?;
                let address = &guard.state.endpoint;
                let file = open_reader(address)?;
                thread::sleep(Duration::from_millis(100));
                let mut received = Zeroizing::new(Vec::new());
                file.take((MAX_PAYLOAD + 1) as u64)
                    .read_to_end(&mut received)?;
                assert!(received.as_slice() == data.as_bytes(), "传输未完成");
                assert!(super::super::wait_done(address, Duration::from_secs(2)));
                Ok(())
            }

            #[test]
            fn flush_watchdog_releases_pipe_when_client_never_reads() -> anyhow::Result<()> {
                let mut cmd = std::process::Command::new("unused");
                let guard = attach(&mut cmd, "buffered test payload")?;
                let address = &guard.state.endpoint;
                let client = open_reader(address)?;
                thread::sleep(Duration::from_millis(350));
                assert!(super::super::is_registered(address));
                assert!(super::super::wait_done(
                    address,
                    IO_TIMEOUT + Duration::from_secs(3)
                ));
                drop(client);
                assert!(open_reader(address).is_err());
                Ok(())
            }

            #[test]
            fn flush_returns_windows_errors() -> anyhow::Result<()> {
                let (_registration, guard) = Registration::new(crate::store::uid())?;
                assert!(flush(INVALID_HANDLE_VALUE, &guard.state).is_err());
                Ok(())
            }
        }
    }

    #[cfg(unix)]
    mod imp {
        use super::{
            CHANNEL_TTL, IO_TIMEOUT, MAX_PAYLOAD, PipeGuard, PipeState, Registration, decode,
            payload,
        };
        use std::{
            fs::DirBuilder,
            io::{self, Read, Write},
            os::unix::{
                fs::DirBuilderExt,
                io::AsRawFd,
                net::{UnixListener, UnixStream},
            },
            path::PathBuf,
            thread,
            time::{Duration, Instant},
        };
        use zeroize::Zeroizing;

        pub const ENDPOINT_ENV: &str = "SSH_ASKPASS_SOCK";
        const SOCKET_RETRY_INTERVAL: Duration = Duration::from_millis(25);

        struct SocketPath {
            dir: PathBuf,
            socket: PathBuf,
            bound: bool,
        }

        impl Drop for SocketPath {
            fn drop(&mut self) {
                if self.bound {
                    let _ = std::fs::remove_file(&self.socket);
                }
                let _ = std::fs::remove_dir(&self.dir);
            }
        }

        pub fn attach(cmd: &mut std::process::Command, secret: &str) -> anyhow::Result<PipeGuard> {
            let helper = std::env::current_exe()?;
            let ciphertext = payload(secret)?;
            // The fixed, short base keeps the socket below macOS's sun_path limit.
            let dir =
                PathBuf::from("/tmp").join(format!("terntty-askpass-{}", crate::store::uid()));
            DirBuilder::new().mode(0o700).create(&dir)?;
            let mut path = SocketPath {
                socket: dir.join("s"),
                dir,
                bound: false,
            };
            let listener = UnixListener::bind(&path.socket)?;
            path.bound = true;
            listener.set_nonblocking(true)?;
            let endpoint = path.socket.to_string_lossy().into_owned();
            let (registration, guard) = Registration::new(endpoint.clone())?;
            thread::Builder::new()
                .name("askpass-socket".into())
                .spawn(move || {
                    let _ = serve(&listener, &registration.0, &ciphertext);
                    drop(ciphertext);
                    drop(listener);
                    drop(path);
                    drop(registration);
                })?;
            cmd.env("SSH_ASKPASS", helper)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env(ENDPOINT_ENV, endpoint)
                .env("DISPLAY", "ssh-as:0");
            Ok(guard)
        }

        fn serve(listener: &UnixListener, state: &PipeState, data: &[u8]) -> io::Result<()> {
            let deadline = Instant::now() + CHANNEL_TTL;
            while Instant::now() < deadline && !state.cancelled() {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if !same_user(peer_uid(&stream), unsafe { libc::geteuid() }) {
                            continue;
                        }
                        let write_deadline = deadline.min(Instant::now() + IO_TIMEOUT);
                        write_payload(&stream, state, data, write_deadline)?;
                        return stream.shutdown(std::net::Shutdown::Write);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(SOCKET_RETRY_INTERVAL);
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }
            Ok(())
        }

        fn write_payload(
            mut stream: &UnixStream,
            state: &PipeState,
            mut data: &[u8],
            deadline: Instant,
        ) -> io::Result<()> {
            // Enforce one deadline across all writes, including on macOS with a stalled reader.
            stream.set_nonblocking(true)?;
            while !data.is_empty() {
                state.check_deadline(deadline)?;
                match stream.write(data) {
                    Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                    Ok(written) => data = &data[written..],
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        let remaining = deadline.saturating_duration_since(Instant::now());
                        thread::sleep(remaining.min(SOCKET_RETRY_INTERVAL));
                    }
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Err(error),
                }
            }
            Ok(())
        }

        fn same_user(peer: io::Result<libc::uid_t>, euid: libc::uid_t) -> bool {
            peer.is_ok_and(|uid| uid == euid)
        }

        #[cfg(target_os = "linux")]
        fn peer_uid(stream: &UnixStream) -> io::Result<libc::uid_t> {
            let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
            let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
            let result = unsafe {
                libc::getsockopt(
                    stream.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_PEERCRED,
                    std::ptr::from_mut(&mut cred).cast(),
                    &mut len,
                )
            };
            if result != 0 {
                return Err(io::Error::last_os_error());
            }
            if len as usize != std::mem::size_of_val(&cred) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(cred.uid)
        }

        #[cfg(target_os = "macos")]
        fn peer_uid(stream: &UnixStream) -> io::Result<libc::uid_t> {
            let (mut euid, mut egid) = (0, 0);
            if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) } != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(euid)
        }

        pub fn read_once(sock_path: &str) -> anyhow::Result<Zeroizing<String>> {
            let stream = UnixStream::connect(sock_path)?;
            anyhow::ensure!(
                same_user(peer_uid(&stream), unsafe { libc::geteuid() }),
                "askpass 端点用户不一致"
            );
            stream.set_read_timeout(Some(IO_TIMEOUT))?;
            let mut buf = Zeroizing::new(Vec::with_capacity(MAX_PAYLOAD + 1));
            stream
                .take((MAX_PAYLOAD + 1) as u64)
                .read_to_end(&mut buf)?;
            decode(&buf)
        }

        pub fn read_once_from_env() -> anyhow::Result<Zeroizing<String>> {
            read_once(&std::env::var(ENDPOINT_ENV)?)
        }

        #[cfg(test)]
        #[test]
        fn peer_credentials_require_matching_uid() -> anyhow::Result<()> {
            let (a, b) = UnixStream::pair()?;
            let uid = unsafe { libc::geteuid() };
            assert!(same_user(peer_uid(&a), uid));
            assert!(same_user(peer_uid(&b), uid));
            assert!(!same_user(Ok(uid.wrapping_add(1)), uid));
            assert!(!same_user(Err(io::ErrorKind::PermissionDenied.into()), uid));
            Ok(())
        }

        #[cfg(test)]
        #[test]
        fn unix_socket_write_checks_deadline_without_a_reader() -> anyhow::Result<()> {
            let (server, _idle_client) = UnixStream::pair()?;
            let buffer_size: libc::c_int = 1024;
            if unsafe {
                libc::setsockopt(
                    server.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_SNDBUF,
                    std::ptr::from_ref(&buffer_size).cast(),
                    std::mem::size_of_val(&buffer_size) as libc::socklen_t,
                )
            } != 0
            {
                return Err(io::Error::last_os_error().into());
            }
            let (registration, guard) = Registration::new("bounded-write-test".into())?;
            let data = vec![b'x'; MAX_PAYLOAD];
            let deadline = Instant::now() + Duration::from_millis(100);
            let error = write_payload(&server, &registration.0, &data, deadline).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);

            drop(guard);
            let deadline = Instant::now() + IO_TIMEOUT;
            let error = write_payload(&server, &registration.0, &data, deadline).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::Interrupted);
            Ok(())
        }

        #[cfg(test)]
        #[test]
        fn unix_socket_retires_with_slow_and_idle_clients() -> anyhow::Result<()> {
            let data = "x".repeat(MAX_PAYLOAD);
            for read in [true, false] {
                let mut cmd = std::process::Command::new("unused");
                let guard = attach(&mut cmd, &data)?;
                let address = &guard.state.endpoint;
                let client = UnixStream::connect(address)?;
                client.set_read_timeout(Some(IO_TIMEOUT))?;
                thread::sleep(Duration::from_millis(100));
                if read {
                    let mut received = Zeroizing::new(Vec::with_capacity(MAX_PAYLOAD + 1));
                    (&client)
                        .take((MAX_PAYLOAD + 1) as u64)
                        .read_to_end(&mut received)?;
                    assert!(received.as_slice() == data.as_bytes(), "传输未完成");
                }
                assert!(super::wait_done(
                    address,
                    IO_TIMEOUT + Duration::from_secs(3)
                ));
                assert!(!std::path::Path::new(address).parent().unwrap().exists());
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_device(auth: Auth) -> Device {
        Device {
            name: "askpass test".into(),
            host: "example.local".into(),
            user: "alice".into(),
            port: 22,
            auth,
            key: if auth == Auth::Key {
                "C:/keys/id_ed25519".into()
            } else {
                String::new()
            },
            ..Default::default()
        }
    }

    fn assert_clean_env_args(cmd: &Command, secret: &str) {
        for arg in cmd.get_args() {
            assert!(
                !arg.to_string_lossy().contains(secret),
                "口令或密文出现在命令行参数"
            );
        }
        for (key, value) in cmd.get_envs() {
            assert_ne!(key, "SSH_AS_ASKPASS");
            let value = value
                .map(|value| value.to_string_lossy())
                .unwrap_or_default();
            assert!(!value.contains(secret), "口令或密文出现在环境变量 {key:?}");
        }
    }

    fn endpoint(cmd: &Command) -> String {
        cmd.get_envs()
            .find_map(|(key, value)| {
                (key == secret_pipe::ENDPOINT_ENV)
                    .then_some(value)
                    .flatten()
            })
            .expect("askpass endpoint")
            .to_string_lossy()
            .into_owned()
    }

    fn assert_retired(endpoint: &str) {
        assert!(secret_pipe::wait_done(endpoint, Duration::from_secs(7)));
        assert!(secret_pipe::read_once(endpoint).is_err());
        #[cfg(unix)]
        assert!(!std::path::Path::new(endpoint).parent().unwrap().exists());
    }

    fn guarded_command(mut cmd: Command) -> Result<PreparedCommand> {
        let guard = secret_pipe::attach(&mut cmd, "test payload")?;
        Ok(PreparedCommand {
            cmd,
            guard: Some(guard),
        })
    }

    #[test]
    fn prompt_classification_matches_password_and_passphrase() {
        assert_eq!(classify_prompt("user@host's password:"), PromptKind::Secret);
        assert_eq!(
            classify_prompt("Enter passphrase for key '/id_ed25519':"),
            PromptKind::Secret
        );
        assert_eq!(
            classify_prompt("Are you sure you want to continue connecting (yes/no/[fingerprint])?"),
            PromptKind::HostConfirm
        );
        assert_eq!(classify_prompt("verification code:"), PromptKind::Ignore);
    }

    #[test]
    fn askpass_channel_single_use_and_absent_from_cmdline_and_env() -> Result<()> {
        let ciphertext = "Q1BTVG9rZW4tQ2lwaGVyLXRleHQtOTk4ODc3";
        for auth in [Auth::Password, Auth::Key] {
            let dev = test_device(auth);
            let cmd = command(&dev, ciphertext, false)?;
            assert_clean_env_args(&cmd, ciphertext);
            let args: Vec<_> = cmd.get_args().collect();
            assert!(args.windows(2).any(|pair| pair == ["-p", "22"]));
            assert!(args.windows(2).any(|pair| pair == ["-l", "alice"]));
            if auth == Auth::Key {
                assert!(
                    args.windows(2)
                        .any(|pair| pair[0] == "-i" && pair[1] == dev.key.as_str())
                );
            }
            let exe = std::env::current_exe()?;
            let ssh_askpass = cmd
                .get_envs()
                .find(|(key, _)| *key == "SSH_ASKPASS")
                .and_then(|(_, value)| value);
            assert_eq!(ssh_askpass, Some(exe.as_os_str()));

            let address = endpoint(&cmd);
            assert!(secret_pipe::is_registered(&address));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir = std::path::Path::new(&address).parent().unwrap();
                assert_eq!(dir.metadata()?.permissions().mode() & 0o777, 0o700);
            }
            let got = secret_pipe::read_once(&address)?;
            assert!(got.as_str() == ciphertext, "askpass 传输内容不匹配");
            assert_retired(&address);
        }
        Ok(())
    }

    #[test]
    fn concurrent_channels_are_isolated() -> Result<()> {
        let dev = test_device(Auth::Password);
        let inputs = ["ciphertext one", "ciphertext two", "ciphertext three"];
        let commands = inputs
            .iter()
            .map(|payload| command(&dev, payload, false))
            .collect::<Result<Vec<_>>>()?;
        let addresses = commands.iter().map(|cmd| endpoint(cmd)).collect::<Vec<_>>();
        assert_eq!(
            addresses
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len(),
            3
        );
        std::thread::scope(|scope| {
            let reads = addresses
                .iter()
                .zip(inputs)
                .map(|(address, expected)| {
                    scope.spawn(move || -> Result<()> {
                        assert!(secret_pipe::is_registered(address));
                        assert!(
                            secret_pipe::read_once(address)?.as_str() == expected,
                            "并发读取数据不匹配"
                        );
                        assert_retired(address);
                        Ok(())
                    })
                })
                .collect::<Vec<_>>();
            for read in reads {
                read.join().unwrap()?;
            }
            Ok(())
        })
    }

    #[test]
    fn empty_secret_or_agent_sets_batchmode_and_no_askpass() -> Result<()> {
        let cmd = command(&test_device(Auth::Password), "", false)?;
        assert!(cmd.get_args().any(|arg| arg == "BatchMode=yes"));
        assert!(!cmd.get_envs().any(|(k, _)| k == "SSH_ASKPASS"));
        assert!(!cmd.get_envs().any(|(k, _)| k == secret_pipe::ENDPOINT_ENV));
        let agent_cmd = command(&test_device(Auth::Agent), "ignored", false)?;
        assert!(agent_cmd.get_args().any(|arg| arg == "BatchMode=yes"));
        assert!(!agent_cmd.get_envs().any(|(k, _)| k == "SSH_ASKPASS"));
        Ok(())
    }

    #[test]
    fn unspawned_command_cancels_its_channel_on_drop() -> Result<()> {
        let cmd = guarded_command(Command::new("unused"))?;
        let address = endpoint(&cmd);
        assert!(secret_pipe::is_registered(&address));
        drop(cmd);
        assert_retired(&address);
        Ok(())
    }

    #[tokio::test]
    async fn spawn_failure_cancels_its_channel() -> Result<()> {
        let missing = std::env::temp_dir()
            .join(crate::store::uid())
            .join("missing");
        let cmd = guarded_command(Command::new(missing))?;
        let address = endpoint(&cmd);
        assert!(spawn(cmd).is_err());
        assert_retired(&address);
        Ok(())
    }

    fn test_child() -> Result<Command> {
        let mut child = Command::new(std::env::current_exe()?);
        child
            .args(["--list"])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        Ok(child)
    }

    #[tokio::test]
    async fn guarded_child_releases_channel_after_early_exit() -> Result<()> {
        let cmd = guarded_command(test_child()?)?;
        let address = endpoint(&cmd);
        let mut child = spawn(cmd)?;
        assert!(child.wait().await?.success());
        assert_retired(&address);
        Ok(())
    }

    #[tokio::test]
    async fn cancelling_task_drops_child_and_channel() -> Result<()> {
        let cmd = guarded_command(test_child()?)?;
        let address = endpoint(&cmd);
        let (ready, started) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let _child = spawn(cmd)?;
            let _ = ready.send(());
            std::future::pending::<Result<()>>().await
        });
        started.await?;
        assert!(secret_pipe::is_registered(&address));
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert_retired(&address);
        Ok(())
    }

    #[test]
    fn askpass_payload_limits() -> Result<()> {
        let payload = "x".repeat(65537);
        for secret in ["", payload.as_str()] {
            let mut cmd = Command::new("unused");
            assert!(secret_pipe::attach(&mut cmd, secret).is_err());
            assert!(
                cmd.get_envs()
                    .all(|(key, _)| key != secret_pipe::ENDPOINT_ENV)
            );
        }
        for secret in ["x", &payload[..65536]] {
            let mut cmd = Command::new("unused");
            let _guard = secret_pipe::attach(&mut cmd, secret)?;
            let address = endpoint(&cmd);
            assert!(
                secret_pipe::read_once(&address)?.as_str() == secret,
                "传输长度或内容错误"
            );
            assert_retired(&address);
        }
        Ok(())
    }

    #[test]
    fn tmux_names_are_stable_and_isolated() -> Result<()> {
        let mut device = test_device(Auth::Agent);
        device.id = "device-one".into();
        let spec = |key: &str| TmuxSpec {
            enabled: true,
            key: Some(key.into()),
        };
        let arg = |cmd: &PreparedCommand| {
            cmd.get_args()
                .last()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        };
        let first = arg(&interactive(&device, "", spec("a1"))?);
        assert_eq!(first, arg(&interactive(&device, "", spec("a1"))?));
        let name = first
            .strip_prefix("tmux new-session -A -s terntty-")
            .unwrap();
        let (digest, key) = name.split_once('-').unwrap();
        assert_eq!(digest.len(), 16);
        assert!(digest.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(key, "a1");
        assert_ne!(first, arg(&interactive(&device, "", spec("a2"))?));
        device.id = "device-two".into();
        assert_ne!(first, arg(&interactive(&device, "", spec("a1"))?));
        assert_ne!(
            arg(&interactive(&device, "", true)?),
            arg(&interactive(&device, "", true)?)
        );
        assert_eq!(arg(&interactive(&device, "", false)?), device.host);
        for invalid in ["", "bad-key", "a1;whoami", &"a".repeat(33)] {
            assert!(interactive(&device, "", spec(invalid)).is_err());
        }
        Ok(())
    }

    #[test]
    fn system_templates_rebuild_the_remote_command() -> Result<()> {
        assert_eq!(
            remote_command("journalctl -u worker@alpha.service --since 005m -n 020")?,
            "/usr/bin/journalctl --no-pager -u 'worker@alpha.service' --since=-5m -n 20"
        );
        assert_eq!(
            remote_command("journalctl -u ssh.service")?,
            "/usr/bin/journalctl --no-pager -u ssh.service -n 200"
        );
        assert_eq!(
            remote_command("ss -tln")?,
            "if test -x /usr/sbin/ss; then exec /usr/sbin/ss -tln; else exec /usr/bin/ss -tln; fi"
        );
        assert_eq!(
            remote_command("ip -br addr")?,
            "if test -x /usr/sbin/ip; then exec /usr/sbin/ip -br addr; else exec /usr/bin/ip -br addr; fi"
        );
        assert_eq!(
            remote_command("systemctl restart ssh.service")?,
            "/usr/bin/systemctl --no-pager --no-ask-password restart ssh.service"
        );
        assert_eq!(
            remote_command("docker logs web --tail=70")?,
            "/usr/bin/docker logs --tail 70 web"
        );
        assert!(remote_command("ss -tln; other").is_err());
        Ok(())
    }

    #[tokio::test]
    async fn exec_rejects_file_templates_before_ssh() {
        for query in [
            "head -n 2 /var/log/example",
            "tail -n 3 /var/log/example",
            "grep -F -n -m 200 READY /var/log/example",
        ] {
            let failure = exec(&Device::default(), "", query).await.unwrap_err();
            assert!(failure.to_string().contains("必须通过受限文件通道"));
        }
    }

    #[test]
    fn askpass_subprocess_entrypoint() {
        if std::env::var("TERNTTY_ASKPASS_TEST_CHILD").ok().as_deref() == Some("1") {
            let ok = crate::ssh::askpass();
            std::process::exit(if ok { 0 } else { 2 });
        }
    }

    #[test]
    fn full_askpass_subprocess_roundtrip_decrypts_once() -> Result<()> {
        let plaintext = zeroize::Zeroizing::new(format!("pw-{}-测试", crate::store::uid()));
        let ciphertext = zeroize::Zeroizing::new(protect(&plaintext, true)?);
        let dev = test_device(Auth::Password);
        let cmd = command(&dev, &ciphertext, false)?;
        assert_clean_env_args(&cmd, &plaintext);
        assert_clean_env_args(&cmd, &ciphertext);

        let run_child = |address: &str, prompt: &str| -> Result<zeroize::Zeroizing<String>> {
            let mut child_cmd = Command::new(std::env::current_exe()?);
            child_cmd
                .args([
                    "--exact",
                    "ssh::tests::askpass_subprocess_entrypoint",
                    "--nocapture",
                    prompt,
                ])
                .env_clear()
                .env("TERNTTY_ASKPASS_TEST_CHILD", "1")
                .env(secret_pipe::ENDPOINT_ENV, address)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            for key in [
                "PATH",
                "SystemRoot",
                "DBUS_SESSION_BUS_ADDRESS",
                "XDG_RUNTIME_DIR",
                "HOME",
            ] {
                if let Some(value) = std::env::var_os(key) {
                    child_cmd.env(key, value);
                }
            }
            let out = child_cmd.output()?;
            assert!(out.status.success(), "askpass 子进程失败");
            let bytes = zeroize::Zeroizing::new(out.stdout);
            Ok(zeroize::Zeroizing::new(
                std::str::from_utf8(&bytes)?.to_owned(),
            ))
        };
        let address = endpoint(&cmd);
        assert!(!run_child(&address, "verification code:")?.contains(plaintext.as_str()));
        assert!(secret_pipe::is_registered(&address));
        let output = run_child(&address, "alice@host's password:")?;
        assert!(output.contains(plaintext.as_str()), "未取得有效口令");
        assert!(
            !output.contains(ciphertext.as_str()),
            "askpass 不应输出密文"
        );
        assert_retired(&address);
        let output = run_child(&address, "alice@host's password:")?;
        assert!(
            !output.contains(plaintext.as_str()),
            "askpass 端点被重复读取"
        );
        Ok(())
    }
}

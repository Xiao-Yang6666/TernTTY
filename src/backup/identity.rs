//! Platform adapter. Never accept a typed OS password or substitute an application password.
#[cfg(target_os = "windows")]
pub async fn verify(
    window: &tauri::WebviewWindow,
    progress: tauri::ipc::Channel<String>,
    pending: impl Fn() -> bool,
) -> anyhow::Result<()> {
    use windows::{
        Security::Credentials::UI::{
            UserConsentVerificationResult as ResultCode, UserConsentVerifier,
            UserConsentVerifierAvailability as Available,
        },
        Win32::{Foundation::HWND, System::WinRT::IUserConsentVerifierInterop},
        core::{HSTRING, factory},
    };
    let handle = window.hwnd()?.0 as isize;
    let available = UserConsentVerifier::CheckAvailabilityAsync()?.await?;
    match available {
        Available::Available => {}
        Available::NotConfiguredForUser | Available::DeviceNotPresent => {
            return wait_for_unlock(progress, pending).await;
        }
        Available::DeviceBusy => anyhow::bail!("Windows Hello 正忙，请稍后重试"),
        Available::DisabledByPolicy => anyhow::bail!("系统策略已禁用 Windows Hello，请联系管理员"),
        _ => anyhow::bail!("无法确认 Windows 验证状态，备份仍锁定"),
    }
    let operation: windows_future::IAsyncOperation<ResultCode> = {
        let api = factory::<UserConsentVerifier, IUserConsentVerifierInterop>()?;
        unsafe {
            api.RequestVerificationForWindowAsync(
                HWND(handle as _),
                &HSTRING::from("验证身份以访问 TernTTY 的备份与恢复"),
            )?
        }
    };
    let result = operation.await?;
    anyhow::ensure!(
        result == ResultCode::Verified,
        "未通过系统身份验证，备份页面保持锁定"
    );
    Ok(())
}

#[cfg(windows)]
fn session() -> anyhow::Result<(u32, bool)> {
    use windows_sys::Win32::System::RemoteDesktop::*;
    let mut buf = std::ptr::null_mut();
    let mut size = 0;
    // WTS allocates this buffer. Copy the fixed-size record before freeing it.
    let info = unsafe {
        if WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buf,
            &mut size,
        ) == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        anyhow::ensure!(!buf.is_null(), "无法读取 Windows 登录状态");
        let copy = (size as usize >= std::mem::size_of::<WTSINFOEXW>())
            .then(|| buf.cast::<WTSINFOEXW>().read_unaligned());
        WTSFreeMemory(buf.cast());
        copy.ok_or_else(|| anyhow::anyhow!("Windows 登录状态不完整"))?
    };
    anyhow::ensure!(info.Level == 1, "不支持的 Windows 会话类型");
    let data = unsafe { info.Data.WTSInfoExLevel1 };
    anyhow::ensure!(data.SessionState == WTSActive, "当前 Windows 会话未激活");
    match data.SessionFlags as u32 {
        WTS_SESSIONSTATE_LOCK => Ok((data.SessionId, true)),
        WTS_SESSIONSTATE_UNLOCK => Ok((data.SessionId, false)),
        _ => anyhow::bail!("无法判断 Windows 锁屏状态"),
    }
}

#[cfg(windows)]
struct UnlockCheck {
    id: u32,
    saw_lock: bool,
}
#[cfg(windows)]
impl UnlockCheck {
    fn start((id, locked): (u32, bool)) -> anyhow::Result<Self> {
        anyhow::ensure!(!locked, "请先解锁 Windows 后重新验证");
        Ok(Self {
            id,
            saw_lock: false,
        })
    }
    fn observe(&mut self, (id, locked): (u32, bool)) -> anyhow::Result<bool> {
        anyhow::ensure!(id == self.id, "Windows 登录会话已改变");
        self.saw_lock |= locked;
        Ok(self.saw_lock && !locked)
    }
}

#[cfg(windows)]
async fn wait_for_unlock(
    progress: tauri::ipc::Channel<String>,
    pending: impl Fn() -> bool,
) -> anyhow::Result<()> {
    use std::time::{Duration, Instant};
    let mut check = UnlockCheck::start(session()?)?;
    let deadline = Instant::now() + Duration::from_secs(120);
    progress.send("lock-screen".into())?;
    loop {
        tokio::time::sleep(Duration::from_millis(200)).await;
        anyhow::ensure!(pending(), "验证已取消");
        anyhow::ensure!(Instant::now() < deadline, "锁屏验证超时，请重试");
        if check.observe(session()?)? {
            return Ok(());
        }
    }
}

#[cfg(all(test, windows))]
#[test]
fn requires_fresh_same_session_lock_and_unlock() {
    assert!(UnlockCheck::start((1, true)).is_err());
    let mut check = UnlockCheck::start((1, false)).unwrap();
    for locked in [false, false, true, true] {
        assert!(!check.observe((1, locked)).unwrap());
    }
    assert!(check.observe((2, false)).is_err());
    assert!(check.observe((1, false)).unwrap());
}
#[cfg(all(test, windows))]
#[test]
#[ignore = "requires an active Windows desktop, only reads session state"]
fn query_active_session() {
    session().unwrap();
}

#[cfg(unix)]
pub async fn verify(_: &tauri::WebviewWindow) -> anyhow::Result<()> {
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let stat = std::fs::read_to_string("/proc/self/stat")?;
        let start = stat
            .rsplit_once(')')
            .and_then(|(_, rest)| rest.split_whitespace().nth(19))
            .ok_or_else(|| anyhow::anyhow!("无法核验本机进程"))?;
        let mut c = tokio::process::Command::new("/usr/bin/pkcheck");
        c.args([
            "--action-id",
            "app.terntty.backup",
            "--process",
            &format!("{},{},{}", std::process::id(), start, unsafe {
                libc::getuid()
            }),
            "--allow-user-interaction",
        ]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd =
        tokio::process::Command::new(std::env::current_exe()?.with_file_name("TernVerify"));
    let status = tokio::time::timeout(
        std::time::Duration::from_secs(90),
        cmd.kill_on_drop(true).status(),
    )
    .await??;
    anyhow::ensure!(
        status.success(),
        "未通过系统身份验证，请检查系统登录与安装包中的认证组件"
    );
    Ok(())
}

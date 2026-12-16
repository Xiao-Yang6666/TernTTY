//! Platform adapter. Never accept a typed OS password or substitute an application password.
#[cfg(target_os = "windows")]
pub async fn verify(window: &tauri::WebviewWindow) -> anyhow::Result<()> {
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
    anyhow::ensure!(
        available == Available::Available,
        "系统验证不可用，请先在 Windows 登录选项中配置 Windows Hello 或 PIN"
    );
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

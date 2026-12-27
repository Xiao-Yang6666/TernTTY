use crate::{IpcResult, err};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{Client, redirect::Policy};
use ring::{
    digest::{SHA256, digest},
    signature::{ED25519, UnparsedPublicKey},
};
use semver::Version;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    io::{self, Cursor, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::Duration,
};

const ROOT: &str = "https://github.com/Xiao-Yang6666/TernTTY/releases";
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const MAX: usize = 256 * 1024 * 1024;
const MAX_NOTES: usize = 4000;
const PREFIX: &str = "TernTTY desktop update v1\n";
const RELAUNCH_HELPER_FLAG: &str = "--ota-relaunch-helper";
const RELAUNCH_WAIT_TIMEOUT_MS: u32 = 120_000;
const RELAUNCH_ERROR_FILE: &str = "ota-relaunch-error.txt";
const MAX_RELAUNCH_ERROR: u64 = 8 * 1024;
const MAX_RELAUNCH_LOG: u64 = 256 * 1024;
const UNWRITABLE_INSTALL: &str = "安装目录不可写，请从官方发行页下载 Setup.exe 手动升级。";

struct ReadyRestart {
    version: String,
    spec: RelaunchSpec,
}

#[derive(Default)]
pub struct Pending(Mutex<Option<ReadyRestart>>);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RelaunchSpec {
    pub parent_pid: u32,
    pub exe: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub log_path: PathBuf,
}

fn stable(v: &str) -> Result<Version> {
    let version = Version::parse(v)?;
    ensure!(
        version.pre.is_empty() && version.build.is_empty(),
        "仅支持正式版本"
    );
    Ok(version)
}

fn client() -> Result<Client> {
    Ok(Client::builder()
        .user_agent(concat!("TernTTY/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .redirect(Policy::custom(|a| {
            if a.previous().len() < 5
                && a.url().scheme() == "https"
                && matches!(
                    a.url().host_str(),
                    Some(
                        "github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                    )
                )
            {
                a.follow()
            } else {
                a.stop()
            }
        }))
        .build()?)
}

async fn fetch(
    http: &Client,
    url: String,
    max: usize,
    progress: Option<&tauri::ipc::Channel<Value>>,
) -> Result<Vec<u8>> {
    let mut res = http
        .get(url)
        .timeout(Duration::from_secs(if progress.is_some() {
            300
        } else {
            15
        }))
        .send()
        .await?
        .error_for_status()?;
    let total = res.content_length();
    ensure!(
        res.status() == 200 && total.unwrap_or(0) <= max as u64,
        "无法获取更新文件"
    );
    if let Some(channel) = progress {
        let _ = channel.send(json!({
            "phase": "downloading",
            "downloaded": 0u64,
            "total": total,
        }));
    }
    let mut buf = Vec::new();
    let mut sent = 0;
    while let Some(chunk) = res.chunk().await? {
        ensure!(buf.len() + chunk.len() <= max, "更新文件过大");
        buf.extend_from_slice(&chunk);
        if let Some(channel) = progress
            && buf.len() - sent >= 131_072
        {
            sent = buf.len();
            channel
                .send(json!({
                    "phase": "downloading",
                    "downloaded": sent as u64,
                    "total": total,
                }))
                .map_err(|_| anyhow::anyhow!("下载已取消"))?;
        }
    }
    if let Some(channel) = progress {
        let _ = channel.send(json!({
            "phase": "downloading",
            "downloaded": buf.len() as u64,
            "total": total,
        }));
    }
    Ok(buf)
}

fn platform() -> Result<(&'static str, bool)> {
    Ok(match (std::env::consts::OS, std::env::consts::ARCH) {
        // Both installer and portable Windows copies update cleanly in place from the signed ZIP.
        ("windows", "x86_64") => ("Windows-x64-Portable.zip", true),
        ("macos", "aarch64") => ("macOS-arm64.dmg", false),
        ("macos", "x86_64") => ("macOS-x86_64.dmg", false),
        ("linux", "x86_64") => ("Linux-amd64.deb", false),
        _ => anyhow::bail!("当前平台请从发行页下载"),
    })
}

fn verify_manifest(doc: &[u8], key: &[u8], version: &str, name: &str) -> Result<String> {
    let envelope: Value = serde_json::from_slice(doc)?;
    let payload = envelope["payload"].as_str().context("缺少更新信息")?;
    let sig = STANDARD.decode(envelope["signature"].as_str().context("缺少签名")?)?;
    UnparsedPublicKey::new(&ED25519, key)
        .verify(format!("{PREFIX}{payload}").as_bytes(), &sig)
        .map_err(|_| anyhow::anyhow!("更新签名无效"))?;
    let data: Value = serde_json::from_str(payload)?;
    ensure!(
        data["version"] == version && stable(version)? > stable(CURRENT)?,
        "更新版本不符或已过期"
    );
    let hash = data["files"][name].as_str().context("此平台没有签名包")?;
    ensure!(
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        "无效摘要"
    );
    Ok(hash.into())
}

fn check_hash(bytes: &[u8], hash: &str) -> Result<()> {
    let actual: String = digest(&SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    ensure!(actual == hash, "安装包校验失败");
    Ok(())
}

fn extract_windows_update_zip(bytes: &[u8]) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).context("无法解析更新 ZIP 包")?;
    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut exe_found = false;
    let mut total = 0usize;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        if entry.is_dir() {
            continue;
        }
        let raw = entry.name().replace('\\', "/");
        if raw.starts_with('/') || raw.split('/').any(|p| p == "..") {
            continue;
        }
        // Strip leading top-level folder (e.g. `TernTTY/`).
        let rel = raw.strip_prefix("TernTTY/").unwrap_or(raw.as_str());
        if rel.is_empty() || rel.contains('\\') {
            continue;
        }
        let lower = rel.to_ascii_lowercase();
        // Never unpack portable-data or any user data directory.
        if lower.starts_with("portable-data/") || lower == "portable-data" {
            continue;
        }
        let target_key = if lower == "terntty.exe" {
            exe_found = true;
            String::new()
        } else if lower == "webview2loader.dll" {
            "WebView2Loader.dll".to_owned()
        } else if lower == "readme.md" {
            "README.md".to_owned()
        } else if lower == "license" {
            "LICENSE".to_owned()
        } else if lower == "notice" {
            "NOTICE".to_owned()
        } else if let Some(ext_name) = rel
            .strip_prefix("extensions/")
            .filter(|n| !n.is_empty() && !n.contains('/'))
        {
            let ext_lower = ext_name.to_ascii_lowercase();
            if ext_lower.ends_with(".tern")
                || ext_lower.ends_with(".json")
                || ext_lower.ends_with(".md")
            {
                format!("extensions/{ext_name}")
            } else {
                continue;
            }
        } else {
            continue;
        };
        let mut out = Vec::new();
        entry.read_to_end(&mut out)?;
        ensure!(out.len() <= MAX, "解压后的更新文件过大");
        total = total.saturating_add(out.len());
        ensure!(total <= MAX, "更新包解压后总大小过大");
        if target_key.is_empty() {
            ensure!(
                out.starts_with(b"MZ"),
                "更新包中的程序与 Windows 平台不匹配"
            );
        }
        files.insert(target_key, out);
    }
    ensure!(
        exe_found && files.contains_key(""),
        "更新包中未找到 TernTTY.exe"
    );
    Ok(files)
}

fn is_ota_backup_file_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if !lower.ends_with(".bak") {
        return false;
    }
    if lower.contains(".ota") {
        return true;
    }
    let parts: Vec<&str> = lower.trim_end_matches(".bak").rsplit('.').collect();
    if parts.len() < 3 {
        return false;
    }
    uuid::Uuid::parse_str(parts[0]).is_ok()
        && !parts[1].is_empty()
        && parts[1].bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

fn cleanup_ota_backups_in(dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if is_ota_backup_file_name(name) && fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

pub fn cleanup_old_ota_backups() {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let _ = cleanup_ota_backups_in(dir);
        let ext_dir = dir.join("extensions");
        if ext_dir.is_dir() {
            let _ = cleanup_ota_backups_in(&ext_dir);
        }
    }
}

fn stage_target_path(target: &Path) -> Result<PathBuf> {
    let parent = target.parent().context("无法确定更新目标目录")?;
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    Ok(parent.join(format!(".ota-stage-{}.{name}", uuid::Uuid::new_v4())))
}

fn replace_files(exe: &Path, files: &BTreeMap<String, Vec<u8>>) -> Result<Vec<PathBuf>> {
    replace_files_with(exe, files, |from, to| fs::rename(from, to)).map_err(update_file_error)
}

fn update_file_error(error: anyhow::Error) -> anyhow::Error {
    let Some(source) = error.downcast_ref::<io::Error>() else {
        return error;
    };
    #[cfg(windows)]
    if matches!(source.raw_os_error(), Some(32 | 33)) {
        return error.context("更新文件正被占用，请先关闭占用这些文件的程序，再重试。");
    }
    if source.kind() == io::ErrorKind::PermissionDenied {
        return error.context(UNWRITABLE_INSTALL);
    }
    error
}

fn replace_files_with(
    exe: &Path,
    files: &BTreeMap<String, Vec<u8>>,
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> Result<Vec<PathBuf>> {
    let dir = exe.parent().context("无法确定程序目录")?;
    let mut stages = Vec::new();
    let mut backups = Vec::new();
    let mut committed = Vec::new();
    let result = (|| -> Result<()> {
        for (rel, content) in files {
            let target = if rel.is_empty() {
                exe.to_path_buf()
            } else {
                let mut full = dir.to_path_buf();
                for part in rel.split('/') {
                    ensure!(
                        !part.is_empty() && part != "." && part != "..",
                        "非法更新路径"
                    );
                    full.push(part);
                }
                full
            };
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).context("无法创建更新目录")?;
            }
            let stage = stage_target_path(&target)?;
            let mut f = fs::File::create_new(&stage).context("无法创建更新暂存文件")?;
            stages.push((target, stage));
            f.write_all(content).context("无法写入更新暂存文件")?;
            f.sync_all().context("无法同步更新暂存文件")?;
        }

        // Replace the main executable last so companions and extensions are already in place.
        stages.sort_by_key(|(target, _)| usize::from(target == exe));
        let stamp = uuid::Uuid::new_v4();
        for (target, _) in &stages {
            match target.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e).with_context(|| format!("无法检查 {}", target.display())),
                Ok(metadata) => ensure!(
                    metadata.is_file(),
                    "更新目标不是普通文件：{}",
                    target.display()
                ),
            }
            let parent = target.parent().unwrap_or(dir);
            let backup = parent.join(format!(
                "{}.{}.{}.bak",
                target.file_name().unwrap_or_default().to_string_lossy(),
                CURRENT,
                stamp
            ));
            rename(target, &backup).with_context(|| format!("无法备份 {}", target.display()))?;
            backups.push((target.clone(), backup));
        }
        for (target, stage) in &stages {
            rename(stage, target).with_context(|| format!("无法替换 {}", target.display()))?;
            committed.push(target.clone());
        }
        Ok(())
    })();

    if let Err(error) = result {
        let mut rollback_failed = false;
        for target in committed.iter().rev() {
            if let Err(e) = fs::remove_file(target) {
                eprintln!("无法移除更新文件 {}：{e}", target.display());
                rollback_failed = true;
            }
        }
        for (target, backup) in backups.iter().rev() {
            if let Err(e) = fs::rename(backup, target) {
                eprintln!("无法恢复备份 {}：{e}", backup.display());
                rollback_failed = true;
            }
        }
        for (_, stage) in &stages {
            if let Err(e) = fs::remove_file(stage)
                && e.kind() != io::ErrorKind::NotFound
            {
                eprintln!("无法清理更新暂存文件 {}：{e}", stage.display());
            }
        }
        return Err(if rollback_failed {
            error.context("更新回滚未完成，请检查安装目录中的备份文件")
        } else {
            error
        });
    }
    Ok(backups.into_iter().map(|(_, backup)| backup).collect())
}

#[cfg(windows)]
fn paths_equal_ignore_case(a: &Path, b: &Path) -> bool {
    fn norm(p: &Path) -> String {
        p.components()
            .as_path()
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .replace('/', "\\")
            .to_ascii_lowercase()
    }
    norm(a) == norm(b)
}

#[cfg(windows)]
fn sync_installed_version(exe: &Path, version: &str) {
    use std::ptr::null_mut;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_SZ, RegCloseKey, RegOpenKeyExW,
        RegQueryValueExW, RegSetValueExW,
    };
    let Some(dir) = exe.parent() else {
        return;
    };
    if !dir.join("Uninstall.exe").is_file() || dir.join("portable-data").exists() {
        return;
    }
    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TernTTY\0"
        .encode_utf16()
        .collect();
    let val_loc: Vec<u16> = "InstallLocation\0".encode_utf16().collect();
    let val_ver: Vec<u16> = "DisplayVersion\0".encode_utf16().collect();
    // SAFETY: NUL-terminated UTF-16 buffers with valid output pointers.
    unsafe {
        let mut hkey: HKEY = null_mut();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            KEY_READ | KEY_SET_VALUE,
            &mut hkey,
        ) != 0
        {
            return;
        }
        let mut buf = [0u16; 1024];
        let mut len = (buf.len() * 2) as u32;
        let mut kind = 0u32;
        let ok = RegQueryValueExW(
            hkey,
            val_loc.as_ptr(),
            null_mut(),
            &mut kind,
            buf.as_mut_ptr().cast(),
            &mut len,
        ) == 0
            && kind == REG_SZ;
        if ok {
            let count = (len as usize / 2).min(buf.len());
            let end = buf[..count].iter().position(|&c| c == 0).unwrap_or(count);
            let recorded = String::from_utf16_lossy(&buf[..end]);
            if recorded.trim().is_empty()
                || paths_equal_ignore_case(Path::new(recorded.trim()), dir)
            {
                let wide_ver: Vec<u16> = version.encode_utf16().chain([0]).collect();
                let _ = RegSetValueExW(
                    hkey,
                    val_ver.as_ptr(),
                    0,
                    REG_SZ,
                    wide_ver.as_ptr().cast(),
                    (wide_ver.len() * 2) as u32,
                );
            }
        }
        let _ = RegCloseKey(hkey);
    }
}

#[cfg(not(windows))]
fn sync_installed_version(_exe: &Path, _version: &str) {}

fn data_dir_for_ota() -> PathBuf {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let portable = dir.join("portable-data");
        if portable.is_dir() {
            return portable;
        }
    }
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(if cfg!(debug_assertions) {
            "SSH-AS-Dev"
        } else {
            "SSH-AS"
        })
}

fn build_relaunch_spec(
    exe: PathBuf,
    args: Vec<OsString>,
    cwd: PathBuf,
    parent_pid: u32,
    data_root: &Path,
) -> RelaunchSpec {
    RelaunchSpec {
        parent_pid,
        exe,
        args: args
            .into_iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect(),
        cwd,
        log_path: data_root.join("ota-relaunch.log"),
    }
}

fn error_marker_path(log_path: &Path) -> PathBuf {
    log_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(RELAUNCH_ERROR_FILE)
}

fn take_relaunch_error(dir: &Path) -> Result<Option<String>> {
    static CONSUMED: Mutex<bool> = Mutex::new(false);
    read_relaunch_error(dir, &CONSUMED)
}

fn read_relaunch_error(dir: &Path, consumed: &Mutex<bool>) -> Result<Option<String>> {
    let mut consumed = consumed.lock().unwrap();
    if *consumed {
        return Ok(None);
    }
    let marker = dir.join(RELAUNCH_ERROR_FILE);
    let metadata = match marker.symlink_metadata() {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).context("无法检查自动重启提示"),
    };
    ensure!(metadata.is_file(), "自动重启提示不是普通文件");

    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(&marker).context("无法打开自动重启提示")?;
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "自动重启提示不是普通文件");
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        ensure!(
            metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
            "自动重启提示不能指向重解析点"
        );
    }
    let mut bytes = Vec::new();
    file.take(MAX_RELAUNCH_ERROR).read_to_end(&mut bytes)?;
    // The UI also escapes the message before inserting it into HTML.
    let message: String = String::from_utf8_lossy(&bytes)
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect();
    *consumed = true;
    if let Err(e) = fs::remove_file(&marker) {
        eprintln!("无法删除已读取的自动重启提示 {}：{e}", marker.display());
    }
    let message = message.trim();
    Ok((!message.is_empty()).then(|| message.to_owned()))
}

fn write_relaunch_spec(data_root: &Path, spec: &RelaunchSpec) -> Result<PathBuf> {
    fs::create_dir_all(data_root).context("无法创建数据目录")?;
    let final_path = data_root.join(format!(".ota-relaunch-{}.json", uuid::Uuid::new_v4()));
    let mut tmp = tempfile::NamedTempFile::new_in(data_root)?;
    serde_json::to_writer_pretty(&mut tmp, spec)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&final_path).context("保存自动重启参数失败")?;
    Ok(final_path)
}

fn relaunch_command(exe: &Path, args: &[String], cwd: &Path) -> Command {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if cwd.is_dir() {
        cmd.current_dir(cwd);
    } else if let Some(parent) = exe.parent().filter(|p| p.is_dir()) {
        cmd.current_dir(parent);
    }
    cmd
}

fn open_relaunch_log(path: &Path) -> io::Result<fs::File> {
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    if log.metadata()?.len() >= MAX_RELAUNCH_LOG {
        // An append-only Windows handle cannot truncate the file.
        fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(path)?;
    }
    Ok(log)
}

#[cfg(windows)]
fn configure_detached_helper(cmd: &mut Command, breakaway: bool) {
    use std::os::windows::process::CommandExt;
    let mut flags = 0x0000_0008 | 0x0000_0200; // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    if breakaway {
        flags |= 0x0100_0000; // CREATE_BREAKAWAY_FROM_JOB
    }
    cmd.creation_flags(flags);
}

#[cfg(not(windows))]
fn configure_detached_helper(cmd: &mut Command, _breakaway: bool) {
    use std::os::unix::process::CommandExt;
    // SAFETY: setsid detaches the relauncher from the parent session.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

fn start_relauncher(spec: &RelaunchSpec, data_root: &Path) -> Result<()> {
    let spec_path = write_relaunch_spec(data_root, spec)?;
    let self_exe = std::env::current_exe().unwrap_or_else(|_| spec.exe.clone());
    let mut last_err: Option<std::io::Error> = None;
    for breakaway in [true, false] {
        let mut cmd = relaunch_command(
            &self_exe,
            &[
                RELAUNCH_HELPER_FLAG.to_owned(),
                spec_path.to_string_lossy().into_owned(),
            ],
            &spec.cwd,
        );
        if let Ok(out) = open_relaunch_log(&spec.log_path)
            && let Ok(err_file) = out.try_clone()
        {
            cmd.stdout(Stdio::from(out)).stderr(Stdio::from(err_file));
        }
        configure_detached_helper(&mut cmd, breakaway);
        match cmd.spawn() {
            Ok(_) => return Ok(()),
            Err(e) => last_err = Some(e),
        }
    }
    let _ = fs::remove_file(&spec_path);
    Err(
        anyhow::Error::new(last_err.unwrap_or_else(|| std::io::Error::other("spawn failed")))
            .context("无法启动自动重启助手"),
    )
}

#[cfg(windows)]
fn wait_for_parent_exit(pid: u32) -> bool {
    use std::time::Instant;
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, WaitForSingleObject},
    };
    const SYNCHRONIZE_ACCESS: u32 = 0x0010_0000;
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    // SAFETY: valid PID passed to OpenProcess; handle closed before returning.
    let handle = unsafe { OpenProcess(SYNCHRONIZE_ACCESS, 0, pid) };
    if handle.is_null() {
        return true;
    }
    let deadline = Instant::now() + Duration::from_millis(RELAUNCH_WAIT_TIMEOUT_MS as u64);
    loop {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis();
        if remaining == 0 {
            unsafe { CloseHandle(handle) };
            return false;
        }
        let rc = unsafe { WaitForSingleObject(handle, remaining.min(1000) as u32) };
        if rc == 0 {
            unsafe { CloseHandle(handle) };
            return true;
        }
    }
}

#[cfg(not(windows))]
fn wait_for_parent_exit(pid: u32) -> bool {
    use std::time::Instant;
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    let deadline = Instant::now() + Duration::from_millis(RELAUNCH_WAIT_TIMEOUT_MS as u64);
    while Instant::now() < deadline {
        if unsafe { libc::kill(pid as libc::pid_t, 0) } != 0 {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    false
}

fn spawn_new_instance(spec: &RelaunchSpec) -> Result<()> {
    let mut cmd = relaunch_command(&spec.exe, &spec.args, &spec.cwd);
    if let Ok(out) = open_relaunch_log(&spec.log_path)
        && let Ok(err_file) = out.try_clone()
    {
        cmd.stdout(Stdio::from(out)).stderr(Stdio::from(err_file));
    }
    let mut child = cmd.spawn().context("启动新版本进程失败")?;
    std::thread::sleep(Duration::from_secs(2));
    match child.try_wait() {
        Ok(None) => Ok(()),
        Ok(Some(status)) => Err(anyhow::anyhow!("新版本启动后立即退出（{status}）")),
        Err(e) => Err(e.into()),
    }
}

fn run_helper_core(
    spec: &RelaunchSpec,
    marker: &Path,
    wait_parent: &dyn Fn(u32) -> bool,
    launch: &mut dyn FnMut(&RelaunchSpec) -> Result<()>,
) -> Result<()> {
    let _ = fs::remove_file(marker);
    let record_error = |message: &str| {
        if let Err(e) =
            fs::File::create_new(marker).and_then(|mut file| file.write_all(message.as_bytes()))
        {
            eprintln!("无法记录自动重启提示 {}：{e}", marker.display());
        }
    };
    if !wait_parent(spec.parent_pid) {
        let msg = "等待旧版 TernTTY 退出超时，请手动重新打开应用。";
        record_error(msg);
        anyhow::bail!("{msg}");
    }
    std::thread::sleep(Duration::from_millis(300));
    let mut last_err = String::new();
    for attempt in 1..=3 {
        match launch(spec) {
            Ok(()) => return Ok(()),
            Err(e) => last_err = format!("第 {attempt} 次拉起失败：{e}"),
        }
    }
    let msg = format!(
        "自动拉起新版 TernTTY 失败（{last_err}）。请手动启动 {}。",
        spec.exe.display()
    );
    record_error(&msg);
    anyhow::bail!("{msg}")
}

pub fn run_ota_relaunch_helper(spec_path: &Path) -> Result<()> {
    let raw = fs::read_to_string(spec_path).context("读取自动重启参数失败")?;
    let spec: RelaunchSpec = serde_json::from_str(&raw).context("自动重启参数格式无效")?;
    let _ = fs::remove_file(spec_path);
    let marker = error_marker_path(&spec.log_path);
    run_helper_core(
        &spec,
        &marker,
        &wait_for_parent_exit,
        &mut spawn_new_instance,
    )
}

#[tauri::command]
pub async fn check_update() -> IpcResult<Value> {
    latest().await.map_err(err)
}

#[tauri::command]
pub fn update_status(pending: tauri::State<'_, Pending>) -> IpcResult<Value> {
    let relaunch_error = take_relaunch_error(&data_dir_for_ota()).unwrap_or_else(|e| {
        eprintln!("读取自动重启提示失败：{e:#}");
        None
    });
    let guard = pending.0.lock().unwrap();
    Ok(json!({
        "current": CURRENT,
        "restart_required": guard.is_some(),
        "installed_version": guard.as_ref().map(|r| r.version.clone()),
        "relaunch_error": relaunch_error,
    }))
}

async fn latest() -> Result<Value> {
    if let Ok(tag) = latest_tag().await {
        if stable(&tag)? <= stable(CURRENT)? {
            return Ok(Value::Null);
        }
        let mut update = json!({"version":tag,"current":CURRENT,"signed":false,"install":false});
        if let Ok((suffix, install)) = platform() {
            let url = format!("{ROOT}/download/v{tag}/update.json");
            if let Ok(doc) = fetch(&client()?, url, 32768, None).await {
                let key = STANDARD.decode(include_str!("release.pub").trim())?;
                let name = format!("TernTTY-{tag}-{suffix}");
                verify_manifest(&doc, &key, &tag, &name)?;
                let envelope: Value = serde_json::from_slice(&doc)?;
                let data: Value =
                    serde_json::from_str(envelope["payload"].as_str().context("无效更新信息")?)?;
                update["signed"] = json!(true);
                update["install"] = json!(install);
                update["notes"] = json!(
                    data["notes"]
                        .as_str()
                        .unwrap_or("")
                        .chars()
                        .take(MAX_NOTES)
                        .collect::<String>()
                );
            }
        }
        return Ok(update);
    }
    let url = "https://api.github.com/repos/Xiao-Yang6666/TernTTY/releases/latest";
    let doc = fetch(&client()?, url.into(), 1024 * 1024, None).await?;
    parse_release(&serde_json::from_slice(&doc)?)
}

async fn latest_tag() -> Result<String> {
    let response = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(10))
        .user_agent("TernTTY")
        .build()?
        .head(format!("{ROOT}/latest"))
        .send()
        .await?;
    ensure!(response.status().is_redirection(), "未找到正式发行版");
    let value = response
        .headers()
        .get("location")
        .context("缺少发行地址")?
        .to_str()?;
    let tag = value
        .strip_prefix(&format!("{ROOT}/tag/v"))
        .context("非官方发行地址")?;
    stable(tag)?;
    Ok(tag.to_owned())
}

fn parse_release(release: &Value) -> Result<Value> {
    let v = release["tag_name"]
        .as_str()
        .and_then(|s| s.strip_prefix('v'))
        .context("发行信息无效")?;
    if stable(v)? <= stable(CURRENT)? || release["draft"] != false || release["prerelease"] != false
    {
        return Ok(Value::Null);
    }
    let has = |name: &str| {
        release["assets"]
            .as_array()
            .is_some_and(|items| items.iter().any(|a| a["name"] == name))
    };
    let target = platform().ok();
    let signed = has("update.json")
        && target.is_some_and(|(suffix, _)| has(&format!("TernTTY-{v}-{suffix}")));
    Ok(json!({
        "version": v,
        "current": CURRENT,
        "signed": signed,
        "install": target.is_some_and(|(_, install)| install),
        "notes": release["body"].as_str().unwrap_or("").chars().take(MAX_NOTES).collect::<String>()
    }))
}

#[tauri::command]
pub fn releases_page() -> IpcResult<()> {
    webbrowser::open(&format!("{ROOT}/latest")).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn apply_update(
    version: String,
    progress: tauri::ipc::Channel<Value>,
    pending: tauri::State<'_, Pending>,
) -> IpcResult<Value> {
    async {
        ensure!(stable(&version)? > stable(CURRENT)?, "版本已过期");
        let (suffix, install) = platform()?;
        let name = format!("TernTTY-{version}-{suffix}");
        let root = format!("{ROOT}/download/v{version}");
        let _ = progress.send(json!({"phase": "verifying", "downloaded": 0u64, "total": Value::Null}));
        let http = client()?;
        let doc = fetch(&http, format!("{root}/update.json"), 32768, None).await?;
        let key = STANDARD.decode(include_str!("release.pub").trim())?;
        let hash = verify_manifest(&doc, &key, &version, &name)?;
        let bytes = fetch(&http, format!("{root}/{name}"), MAX, Some(&progress)).await?;
        let _ = progress.send(json!({"phase": "verifying", "downloaded": bytes.len() as u64, "total": bytes.len() as u64}));
        check_hash(&bytes, &hash)?;
        if install {
            let _ = progress.send(json!({"phase": "applying", "downloaded": bytes.len() as u64, "total": bytes.len() as u64}));
            let ver = version.clone();
            let spec = tokio::task::spawn_blocking(move || -> Result<RelaunchSpec> {
                let files = extract_windows_update_zip(&bytes)?;
                let exe = std::env::current_exe()?;
                replace_files(&exe, &files)?;
                sync_installed_version(&exe, &ver);
                let data_root = data_dir_for_ota();
                Ok(build_relaunch_spec(
                    exe,
                    std::env::args_os().skip(1).collect(),
                    std::env::current_dir().unwrap_or_default(),
                    std::process::id(),
                    &data_root,
                ))
            })
            .await??;
            *pending.0.lock().unwrap() = Some(ReadyRestart {
                version: version.clone(),
                spec,
            });
            let _ = progress.send(json!({"phase": "done", "downloaded": 0u64, "total": Value::Null}));
            return Ok(json!({
                "installed": true,
                "restart_required": true,
                "version": version,
                "path": ""
            }));
        }
        let dir = dirs::download_dir().context("未找到下载目录")?;
        let mut file = tempfile::Builder::new()
            .prefix("TernTTY-")
            .suffix(".tmp")
            .tempfile_in(&dir)?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        let path = dir.join(name);
        file.persist_noclobber(&path)
            .context("无法保存，请检查是否已有同名文件")?;
        let _ = progress.send(json!({"phase": "done", "downloaded": bytes.len() as u64, "total": bytes.len() as u64}));
        Ok(json!({
            "installed": false,
            "restart_required": false,
            "version": version,
            "path": path.display().to_string()
        }))
    }
    .await
    .map_err(err)
}

#[tauri::command]
pub async fn restart_for_update(
    app: tauri::AppHandle,
    version: String,
    pending: tauri::State<'_, Pending>,
) -> IpcResult<()> {
    let spec = {
        let lock = pending.0.lock().unwrap();
        let item = lock
            .as_ref()
            .ok_or_else(|| "尚未安装待切换的新版本".to_owned())?;
        ensure_msg(item.version == version, "请重新确认版本")?;
        item.spec.clone()
    };
    let data_root = data_dir_for_ota();
    start_relauncher(&spec, &data_root).map_err(err)?;
    app.exit(0);
    Ok(())
}

fn ensure_msg(ok: bool, msg: &str) -> IpcResult<()> {
    if ok { Ok(()) } else { Err(msg.to_owned()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    #[tokio::test]
    #[ignore = "contacts public GitHub release and plugin catalog"]
    async fn update_endpoints() -> Result<()> {
        latest().await?;
        let catalog = crate::plugins::plugin_catalog(Some("Xiao-Yang6666/TernTTY-Plugins".into()))
            .await
            .map_err(anyhow::Error::msg)?;
        ensure!(!catalog.is_empty(), "未读取到更新目录");
        Ok(())
    }

    #[test]
    fn only_stable_releases() -> Result<()> {
        let mut doc = json!({"tag_name":"v99.1.0","draft":false,"prerelease":false,"assets":[]});
        assert_eq!(parse_release(&doc)?["signed"], false);
        doc["draft"] = json!(true);
        assert!(parse_release(&doc)?.is_null());
        doc["draft"] = json!(false);
        doc["prerelease"] = json!(true);
        assert!(parse_release(&doc)?.is_null());
        Ok(())
    }

    #[test]
    fn signed_update_is_bound_to_version_and_artifact() -> Result<()> {
        let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
        let public = key.public_key().as_ref();
        let make = |v: &str| {
            let payload = json!({"version":v,"files":{"app":"a".repeat(64)}}).to_string();
            let sig = key.sign(format!("{PREFIX}{payload}").as_bytes());
            json!({"payload":payload,"signature":STANDARD.encode(sig.as_ref())})
                .to_string()
                .into_bytes()
        };
        let v = "99.1.2";
        let doc = make(v);
        assert_eq!(verify_manifest(&doc, public, v, "app")?, "a".repeat(64));
        assert!(verify_manifest(&doc, public, v, "other").is_err());
        assert!(verify_manifest(&doc, public, "99.1.3", "app").is_err());
        assert!(verify_manifest(&doc, &[0; 32], v, "app").is_err());
        assert!(verify_manifest(&make(CURRENT), public, CURRENT, "app").is_err());
        assert!(check_hash(b"altered", &"a".repeat(64)).is_err());
        assert!(stable("1.2.3-beta").is_err());
        Ok(())
    }

    #[test]
    fn windows_zip_extraction_excludes_portable_data_and_traversal() -> Result<()> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            z.start_file("TernTTY/TernTTY.exe", opts)?;
            z.write_all(b"MZfake-terntty")?;
            z.start_file("TernTTY/WebView2Loader.dll", opts)?;
            z.write_all(b"dll")?;
            z.start_file("TernTTY/extensions/index.json", opts)?;
            z.write_all(b"{}")?;
            z.start_file("TernTTY/portable-data/.keep", opts)?;
            z.write_all(b"keep")?;
            z.start_file("TernTTY/portable-data/devices.sqlite", opts)?;
            z.write_all(b"db")?;
            z.start_file("TernTTY/../evil.exe", opts)?;
            z.write_all(b"MZevil")?;
            z.start_file("TernTTY/extensions/sub/nested.json", opts)?;
            z.write_all(b"{}")?;
            z.finish()?;
        }
        let files = extract_windows_update_zip(&buf.into_inner())?;
        assert_eq!(files.get("").unwrap(), b"MZfake-terntty");
        assert_eq!(files.get("WebView2Loader.dll").unwrap(), b"dll");
        assert_eq!(files.get("extensions/index.json").unwrap(), b"{}");
        assert!(!files.keys().any(|k| k.contains("portable-data")));
        assert!(!files.keys().any(|k| k.contains("evil")));
        assert!(!files.keys().any(|k| k.contains("nested")));
        Ok(())
    }

    #[test]
    fn atomic_replace_updates_exe_dll_extensions_and_cleans_backups() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let exe = dir.path().join("TernTTY.exe");
        let dll = dir.path().join("WebView2Loader.dll");
        let ext_dir = dir.path().join("extensions");
        fs::create_dir_all(&ext_dir)?;
        let idx = ext_dir.join("index.json");
        fs::write(&exe, b"old-exe")?;
        fs::write(&dll, b"old-dll")?;
        fs::write(&idx, b"old-idx")?;

        let mut files = BTreeMap::new();
        files.insert(String::new(), b"new-exe".to_vec());
        files.insert("WebView2Loader.dll".into(), b"new-dll".to_vec());
        files.insert("extensions/index.json".into(), b"new-idx".to_vec());
        let backups = replace_files(&exe, &files)?;
        assert_eq!(backups.len(), 3);
        assert_eq!(fs::read(&exe)?, b"new-exe");
        assert_eq!(fs::read(&dll)?, b"new-dll");
        assert_eq!(fs::read(&idx)?, b"new-idx");

        assert_eq!(cleanup_ota_backups_in(dir.path()), 2);
        assert_eq!(cleanup_ota_backups_in(&ext_dir), 1);
        assert!(exe.exists() && dll.exists() && idx.exists());
        Ok(())
    }

    #[test]
    fn permission_error_keeps_the_operation_and_io_source() {
        for operation in ["创建更新目录", "创建更新暂存文件", "写入更新暂存文件"]
        {
            let original = anyhow::Error::new(io::Error::from(io::ErrorKind::PermissionDenied));
            let error = update_file_error(original.context(operation));
            assert!(error.to_string().starts_with(UNWRITABLE_INSTALL));
            assert!(format!("{error:#}").contains(operation));
            assert_eq!(
                error.downcast_ref::<io::Error>().unwrap().kind(),
                io::ErrorKind::PermissionDenied
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_sharing_errors_suggest_closing_the_owner() {
        for code in [32, 33] {
            let error = update_file_error(io::Error::from_raw_os_error(code).into());
            assert!(error.to_string().contains("关闭占用这些文件的程序"));
            assert_eq!(
                error.downcast_ref::<io::Error>().unwrap().raw_os_error(),
                Some(code)
            );
        }
    }

    #[test]
    fn replacement_denied_during_backup_or_commit_restores_original_files() -> Result<()> {
        for during_commit in [false, true] {
            let dir = tempfile::tempdir()?;
            let exe = dir.path().join("TernTTY.exe");
            let dll = dir.path().join("WebView2Loader.dll");
            let added = dir.path().join("README.md");
            fs::write(&exe, b"old exe")?;
            fs::write(&dll, b"old dll")?;
            let files = BTreeMap::from([
                (String::new(), b"new exe".to_vec()),
                ("README.md".to_owned(), b"new readme".to_vec()),
                ("WebView2Loader.dll".to_owned(), b"new dll".to_vec()),
            ]);
            let error = replace_files_with(&exe, &files, |from, to| {
                let fail = if during_commit {
                    to == exe
                } else {
                    from == exe
                };
                if fail {
                    if during_commit {
                        assert_eq!(fs::read(&dll)?, b"new dll");
                        assert!(added.is_file());
                    } else {
                        assert!(!dll.exists());
                    }
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
                fs::rename(from, to)
            })
            .map_err(update_file_error)
            .unwrap_err();
            assert_eq!(error.to_string(), UNWRITABLE_INSTALL);
            assert_eq!(fs::read(&exe)?, b"old exe");
            assert_eq!(fs::read(&dll)?, b"old dll");
            assert_eq!(fs::read_dir(dir.path())?.count(), 2);
        }
        Ok(())
    }

    #[test]
    fn staging_failure_cleans_previously_staged_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let exe = dir.path().join("TernTTY.exe");
        fs::write(&exe, b"old exe")?;
        fs::write(dir.path().join("extensions"), b"not a directory")?;
        let files = BTreeMap::from([
            (String::new(), b"new exe".to_vec()),
            ("extensions/test.json".to_owned(), b"extension".to_vec()),
        ]);
        assert!(replace_files(&exe, &files).is_err());
        assert_eq!(fs::read(&exe)?, b"old exe");
        assert_eq!(fs::read_dir(dir.path())?.count(), 2);
        Ok(())
    }

    #[test]
    fn relaunch_marker_is_bounded_sanitized_and_consumed_once() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let consumed = Mutex::new(false);
        let marker = dir.path().join(RELAUNCH_ERROR_FILE);
        assert_eq!(read_relaunch_error(dir.path(), &consumed)?, None);
        fs::create_dir(&marker)?;
        assert!(read_relaunch_error(dir.path(), &consumed).is_err());
        fs::remove_dir(&marker)?;
        let mut corrupt = b"restart\x00\xff\n".to_vec();
        corrupt.resize(MAX_RELAUNCH_ERROR as usize, b'x');
        corrupt.extend_from_slice(b"tail");
        fs::write(&marker, corrupt)?;
        let message = read_relaunch_error(dir.path(), &consumed)?.unwrap();
        assert!(message.starts_with("restart\u{fffd}\n"));
        assert!(!message.contains("tail"));
        assert!(!marker.exists());
        fs::write(&marker, "unexpected second marker")?;
        assert_eq!(read_relaunch_error(dir.path(), &consumed)?, None);
        assert!(marker.is_file());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn relaunch_marker_does_not_follow_a_symlink() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let other = dir.path().join("other.txt");
        fs::write(&other, "untouched")?;
        std::os::unix::fs::symlink(&other, dir.path().join(RELAUNCH_ERROR_FILE))?;
        assert!(read_relaunch_error(dir.path(), &Mutex::new(false)).is_err());
        assert_eq!(fs::read_to_string(other)?, "untouched");
        Ok(())
    }

    #[cfg(windows)]
    #[test]
    fn relaunch_marker_is_not_repeated_if_removal_fails() -> Result<()> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

        let dir = tempfile::tempdir()?;
        let consumed = Mutex::new(false);
        let marker = dir.path().join(RELAUNCH_ERROR_FILE);
        fs::write(&marker, "please restart")?;
        let hold = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&marker)?;
        let message = read_relaunch_error(dir.path(), &consumed)?;
        assert_eq!(message.as_deref(), Some("please restart"));
        assert!(marker.exists());
        drop(hold);
        assert_eq!(read_relaunch_error(dir.path(), &consumed)?, None);
        Ok(())
    }

    #[test]
    fn relaunch_preserves_args_and_falls_back_from_a_missing_cwd() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let exe = dir.path().join("TernTTY.exe");
        let cwd = dir.path().join("working folder");
        let args = vec!["--background".to_owned(), "argument with spaces".to_owned()];
        fs::create_dir(&cwd)?;
        let command = relaunch_command(&exe, &args, &cwd);
        assert_eq!(command.get_current_dir(), Some(cwd.as_path()));
        assert!(command.get_args().eq(args.iter().map(std::ffi::OsStr::new)));
        fs::remove_dir(&cwd)?;
        let command = relaunch_command(&exe, &args, &cwd);
        assert_eq!(command.get_current_dir(), Some(dir.path()));
        assert!(command.get_args().eq(args.iter().map(std::ffi::OsStr::new)));
        let command = relaunch_command(&cwd.join("TernTTY.exe"), &args, &cwd);
        assert_eq!(command.get_current_dir(), None);
        Ok(())
    }

    #[test]
    fn relaunch_log_appends_then_truncates_at_the_limit() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("ota-relaunch.log");
        fs::write(&path, b"previous ")?;
        open_relaunch_log(&path)?.write_all(b"next")?;
        assert_eq!(fs::read(&path)?, b"previous next");
        fs::OpenOptions::new()
            .write(true)
            .open(&path)?
            .set_len(MAX_RELAUNCH_LOG)?;
        open_relaunch_log(&path)?.write_all(b"after rotation")?;
        assert_eq!(fs::read(&path)?, b"after rotation");
        Ok(())
    }

    #[test]
    fn helper_waits_for_parent_and_retries_launch() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let spec = build_relaunch_spec(
            dir.path().join("TernTTY.exe"),
            vec![OsString::from("--background")],
            dir.path().to_path_buf(),
            4242,
            dir.path(),
        );
        let marker = error_marker_path(&spec.log_path);
        let mut launched = 0usize;
        assert!(
            run_helper_core(&spec, &marker, &|_| false, &mut |_| {
                launched += 1;
                Ok(())
            })
            .is_err()
        );
        assert_eq!(launched, 0);
        assert!(marker.exists());

        let mut calls = 0usize;
        run_helper_core(&spec, &marker, &|_| true, &mut |_| {
            calls += 1;
            if calls < 2 {
                anyhow::bail!("temporary");
            }
            Ok(())
        })?;
        assert_eq!(calls, 2);
        assert!(!marker.exists());
        Ok(())
    }
}

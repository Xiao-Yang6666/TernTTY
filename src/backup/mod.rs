mod cloud;
mod identity;
mod oauth;
mod snapshot;
use crate::{
    Hub, IpcResult, Sessions, Store, Transfers, plugin_windows,
    store::{now, protect},
    uid,
};
use anyhow::{Context, Result, bail, ensure};
use cloud::Target;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
pub use snapshot::RestoreMode;
use snapshot::{CredentialCheck, Snapshot, check_choices, fingerprint};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zeroize::{Zeroize, Zeroizing};

const TTL: u64 = 300;

#[derive(Default)]
pub struct WorkState(Mutex<Work>);

#[derive(Default)]
struct Work {
    ui_busy: bool,
    backups: usize,
    restoring: bool,
    #[cfg(windows)]
    handle: Option<std::os::windows::io::OwnedHandle>,
}
impl Work {
    fn busy(&self) -> bool {
        self.ui_busy || self.backups != 0 || self.restoring
    }
    fn protect(&mut self) -> Result<()> {
        #[cfg(windows)]
        if self.handle.is_none() {
            use std::os::windows::io::{FromRawHandle, OwnedHandle};
            use windows_sys::Win32::System::Threading::CreateMutexW;

            let name: Vec<_> = format!("Local\\TernTTY.Work.{}\0", std::process::id())
                .encode_utf16()
                .collect();
            // The name is NUL-terminated and the returned handle has one owner.
            let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error()).context("无法设置安装保护");
            }
            self.handle = Some(unsafe { OwnedHandle::from_raw_handle(handle) });
        }
        Ok(())
    }
    fn release_if_idle(&mut self) {
        #[cfg(windows)]
        if !self.busy() {
            self.handle = None;
        }
    }
}
impl WorkState {
    pub fn set_ui_busy(&self, busy: bool) -> Result<()> {
        let mut work = self.0.lock().unwrap();
        if busy {
            work.protect()?;
        }
        work.ui_busy = busy;
        work.release_if_idle();
        Ok(())
    }
    pub fn busy(&self) -> bool {
        self.0.lock().unwrap().busy()
    }
    #[cfg(test)]
    pub fn restoring(&self) -> bool {
        self.0.lock().unwrap().restoring
    }
    pub fn try_begin_restore(&self) -> Result<WorkGuard<'_>> {
        let mut work = self.0.lock().unwrap();
        ensure!(!work.busy(), "请先完成当前工作再全量还原");
        work.protect()?;
        work.restoring = true;
        Ok(WorkGuard {
            state: self,
            restore: true,
        })
    }
    pub fn begin_backup(&self) -> Result<WorkGuard<'_>> {
        let mut work = self.0.lock().unwrap();
        ensure!(!work.restoring, "全量还原正在进行");
        work.protect()?;
        work.backups += 1;
        Ok(WorkGuard {
            state: self,
            restore: false,
        })
    }
}
pub struct WorkGuard<'a> {
    state: &'a WorkState,
    restore: bool,
}
impl Drop for WorkGuard<'_> {
    fn drop(&mut self) {
        let mut work = self.state.0.lock().unwrap();
        if self.restore {
            work.restoring = false;
        } else {
            work.backups -= 1;
        }
        work.release_if_idle();
    }
}

struct Preview {
    challenge: String,
    mode: RestoreMode,
    snapshot: Snapshot,
    conflicts: Value,
    local_counts: Value,
    fingerprint: [u8; 32],
}
impl Preview {
    fn prepare(db: &Store, mode: RestoreMode, snapshot: Snapshot) -> Result<Self> {
        let mut result = snapshot.preview(db, mode)?;
        Ok(Self {
            challenge: uid(),
            mode,
            snapshot,
            conflicts: result["conflicts"].take(),
            local_counts: result["localCounts"].take(),
            fingerprint: fingerprint(db)?,
        })
    }
    fn response(&self) -> Value {
        json!({"challenge":self.challenge,"mode":self.mode,"summary":self.snapshot.summary(),
            "conflicts":self.conflicts,"localCounts":self.local_counts})
    }
    fn check(&self, request: &Request) -> Result<()> {
        ensure!(
            self.challenge == request.challenge && self.mode == request.mode,
            "预览已过期或恢复模式不匹配"
        );
        if self.mode == RestoreMode::Replace {
            ensure!(
                request.confirm == "REPLACE" && request.choices.is_empty(),
                "请确认全量还原"
            );
        }
        check_choices(&self.conflicts, &request.choices)
    }
}

struct Ticket {
    id: String,
    start: Instant,
    cloud: Option<Target>,
    preview: Option<Preview>,
    preview_epoch: u64,
    public: Option<(String, Target, String, Vec<u8>)>,
}
impl Ticket {
    fn take_preview(&mut self, request: &Request) -> Result<Preview> {
        let preview = self.preview.take().context("请重新预览")?;
        preview.check(request)?;
        Ok(preview)
    }
    fn cancel(&mut self) {
        self.preview_epoch += 1;
        self.preview = None;
        self.public = None;
    }
}
#[derive(Default)]
pub struct Vault(Mutex<Option<Ticket>>, std::sync::atomic::AtomicU64);
impl Vault {
    pub fn clear(&self) {
        self.begin();
    }
    fn begin(&self) -> u64 {
        let mut ticket = self.0.lock().unwrap();
        ticket.take();
        self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
    }
    fn pending(&self, epoch: u64) -> bool {
        self.1.load(std::sync::atomic::Ordering::SeqCst) == epoch
    }
    fn with<T>(&self, id: &str, action: impl FnOnce(&mut Ticket) -> Result<T>) -> Result<T> {
        let mut data = self.0.lock().unwrap();
        let t = data
            .as_mut()
            .filter(|v| v.id == id && v.start.elapsed().as_secs() < TTL)
            .context("备份页面已锁定，请重新验证")?;
        action(t)
    }
}
#[tauri::command]
pub async fn backup_unlock(
    window: WebviewWindow,
    vault: State<'_, Vault>,
    progress: tauri::ipc::Channel<String>,
) -> IpcResult<Value> {
    let epoch = vault.begin();
    #[cfg(windows)]
    identity::verify(&window, progress, || vault.pending(epoch))
        .await
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        drop(progress);
        identity::verify(&window).await.map_err(|e| e.to_string())?;
    }
    if !window.is_visible().unwrap_or(false) {
        return Err("窗口已隐藏".into());
    }
    let id = uid();
    let mut ticket = vault.0.lock().unwrap();
    if !vault.pending(epoch) {
        return Err("验证已取消".into());
    }
    *ticket = Some(Ticket {
        id: id.clone(),
        start: Instant::now(),
        cloud: None,
        preview: None,
        preview_epoch: 0,
        public: None,
    });
    Ok(
        json!({"session":id,"ttl":TTL,"google":!oauth::configured(true).is_empty(),"microsoft":!oauth::configured(false).is_empty()}),
    )
}
#[tauri::command]
pub fn backup_lock(vault: State<Vault>) {
    vault.clear()
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Request {
    op: String,
    session: String,
    password: String,
    target: Target,
    file: String,
    challenge: String,
    confirm: String,
    mode: RestoreMode,
    choices: HashMap<String, bool>,
    interval: u64,
}
fn archive(hub: &Hub, password: &str) -> Result<Vec<u8>> {
    let snapshot = {
        let state = hub.lock().unwrap();
        state.db.checkpoint(false)?;
        Snapshot::capture(&state.db)?
    };
    let plain = Zeroizing::new(serde_json::to_vec(&snapshot)?);
    tern_backup::seal(&plain, password)
}
fn name() -> String {
    format!("tern-{}-{}.ternbak", now(), &uid()[..10])
}
fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    ensure!(
        path.extension().is_some_and(|ext| ext == "ternbak"),
        "请选择 .ternbak 文件"
    );
    let mut f = tempfile::NamedTempFile::new_in(path.parent().context("无效目录")?)?;
    f.write_all(bytes)?;
    f.as_file().sync_all()?;
    f.persist_noclobber(path)
        .context("保存失败，请选择不存在的文件名并检查目录权限")?;
    Ok(())
}
#[tauri::command]
pub async fn backup_action(
    app: AppHandle,
    hub: State<'_, Hub>,
    request: Request,
) -> IpcResult<Value> {
    let hub = hub.inner().clone();
    tokio::task::spawn_blocking(move || action(&app, &hub, request))
        .await
        .map_err(|_| "备份任务中断".to_string())?
        .map_err(|e| e.to_string())
}
fn action(app: &AppHandle, hub: &Hub, mut r: Request) -> Result<Value> {
    let vault = app.state::<Vault>();
    let valid = || vault.with(&r.session, |_| Ok(()));
    let pw = Zeroizing::new(std::mem::take(&mut r.password));
    valid()?;
    let target = &mut r.target;
    let local = target.provider == "local";
    let dialog = || app.dialog().file().add_filter("TernTTY", &["ternbak"]);
    if target.oauth() && matches!(r.op.as_str(), "save" | "list" | "open" | "schedule") {
        *target = vault.with(&r.session, |s| {
            s.cloud
                .clone()
                .filter(|t| t.provider == target.provider)
                .context("请先登录云盘")
        })?;
    }
    match r.op.as_str() {
        "login" => {
            ensure!(target.oauth(), "不支持的云盘");
            target.refresh.clear();
            target.token.clear();
            oauth::login(target, false, || valid().is_ok())?;
            vault.with(&r.session, |s| {
                s.cloud = Some(target.clone());
                Ok(json!(true))
            })
        }
        "list" => {
            let list = target.list()?;
            valid()?;
            Ok(json!(list))
        }
        "save" => {
            let file = name();
            let dest = if local {
                let Some(path) = dialog().set_file_name(&file).blocking_save_file() else {
                    return Ok(Value::Null);
                };
                Some(path.into_path()?)
            } else {
                None
            };
            let work = app.state::<WorkState>();
            let _guard = work.begin_backup()?;
            valid()?;
            let bytes = archive(hub, &pw)?;
            let size = bytes.len();
            valid()?;
            if let Some(path) = dest {
                save(&path, &bytes)?
            } else if !target.private()? {
                return vault.with(&r.session, |s| {
                    let id = uid();
                    s.public = Some((id.clone(), target.clone(), file, bytes));
                    Ok(json!({"public":target.endpoint,"challenge":id}))
                });
            } else {
                valid()?;
                target.upload(&file, bytes, false)?;
            }
            Ok(json!({"size":size}))
        }
        "publish" => {
            let work = app.state::<WorkState>();
            let _guard = work.begin_backup()?;
            let (id, t, file, bytes) =
                vault.with(&r.session, |s| s.public.take().context("确认已失效"))?;
            ensure!(
                id == r.challenge
                    && t.endpoint == r.confirm
                    && matches!(t.provider.as_str(), "github" | "gitee"),
                "仓库确认不匹配"
            );
            let size = bytes.len();
            t.upload(&file, bytes, true)?;
            Ok(json!({"size":size}))
        }
        "open" => {
            let epoch = vault.with(&r.session, |s| {
                s.preview = None;
                s.preview_epoch += 1;
                Ok(s.preview_epoch)
            })?;
            let bytes = if local {
                let Some(path) = dialog().blocking_pick_file() else {
                    return Ok(Value::Null);
                };
                let path = path.into_path()?;
                ensure!(path.is_file(), "请选择备份文件");
                cloud::bounded(std::fs::File::open(path)?, tern_backup::MAX_ARCHIVE)?
            } else {
                target.download(&r.file)?
            };
            valid()?;
            let decoded = tern_backup::open(bytes, &pw)?;
            let snapshot: Snapshot =
                serde_json::from_slice(&decoded).context("无法解析备份配置")?;
            vault.with(&r.session, |s| {
                ensure!(s.preview_epoch == epoch, "预览已取消");
                let state = hub.lock().unwrap();
                let preview = Preview::prepare(&state.db, r.mode, snapshot)?;
                ensure!(
                    s.start.elapsed().as_secs() < TTL,
                    "备份页面已锁定，请重新验证"
                );
                let response = preview.response();
                s.preview = Some(preview);
                Ok(response)
            })
        }
        "merge" => restore(app, hub, &vault, &r),
        "cancel" => vault.with(&r.session, |s| {
            s.cancel();
            Ok(Value::Null)
        }),
        "status" => status(&hub.lock().unwrap().db),
        "disable" => {
            let work = app.state::<WorkState>();
            let _guard = work.begin_backup()?;
            let db = &hub.lock().unwrap().db;
            db.db.execute(
                "DELETE FROM settings WHERE key IN ('schedule','schedule_status')",
                [],
            )?;
            Ok(Value::Null)
        }
        "schedule" => {
            ensure!(matches!(r.interval, 1 | 6 | 12 | 24 | 168), "无效周期");
            ensure!(
                pw.trim().chars().count() >= 10 && pw.len() <= 1024,
                "备份密码应至少 10 个字符"
            );
            if local {
                let Some(path) = app.dialog().file().blocking_pick_folder() else {
                    return Ok(Value::Null);
                };
                *target = Target {
                    provider: "local".into(),
                    endpoint: path.into_path()?.to_str().context("目录无效")?.to_owned(),
                    ..Default::default()
                };
            } else {
                ensure!(
                    target.private()?,
                    "定时备份仅支持私有仓库，公开仓库需逐次确认"
                );
                if target.oauth() {
                    ensure!(!target.refresh.is_empty(), "未获离线授权，请重新登录");
                    target.token.clear();
                }
            }
            let schedule = Schedule {
                target: target.clone(),
                password: pw.to_string(),
                interval: r.interval,
            };
            let work = app.state::<WorkState>();
            let _guard = work.begin_backup()?;
            let sealed = schedule.seal()?;
            valid()?;
            let db = &hub.lock().unwrap().db;
            let tx = db.db.unchecked_transaction()?;
            db.put("schedule", &sealed)?;
            db.put("schedule_status",&json!({"provider":target.provider,"endpoint":target.endpoint,"interval":r.interval,"next":now()+r.interval*3600}).to_string())?;
            tx.commit()?;
            status(db)
        }
        _ => bail!("未知操作"),
    }
}

struct Restored {
    result: Value,
    credentials: Vec<CredentialCheck>,
    affected: HashSet<String>,
}

fn apply_restore(db: &Store, preview: &Preview, request: &Request) -> Result<Restored> {
    preview.check(request)?;
    preview.snapshot.validate()?;
    ensure!(
        fingerprint(db)? == preview.fingerprint,
        "本地数据已变化，请重新预览"
    );
    let before = db.devices()?;
    let path = pre_restore_snapshot(db)?;
    let mut warnings = Vec::new();
    if let Err(error) = rotate_snapshots(&path) {
        eprintln!("SQLite snapshot rotation: {error:#}");
        warnings.push("部分旧安全快照未能清理，下次还原时将重试");
    }
    let tx = db.db.unchecked_transaction()?;
    let mut result = preview.snapshot.apply_tx(
        db,
        preview.mode,
        Some((&preview.conflicts, &request.choices)),
    )?;
    let credentials = CredentialCheck::collect(db)?;
    let after: HashMap<_, _> = db
        .devices()?
        .into_iter()
        .map(|dev| (dev.id.clone(), dev))
        .collect();
    let mut affected: HashSet<_> = before
        .into_iter()
        .filter(|dev| preview.mode == RestoreMode::Replace || after.get(&dev.id) != Some(dev))
        .map(|dev| dev.id)
        .collect();
    if preview.mode == RestoreMode::Replace {
        affected.extend(after.into_keys());
    }
    tx.commit()?;
    result["snapshotName"] = json!(path.file_name().and_then(|name| name.to_str()));
    result["warnings"] = json!(warnings);
    Ok(Restored {
        result,
        credentials,
        affected,
    })
}

fn restore(app: &AppHandle, hub: &Hub, vault: &Vault, request: &Request) -> Result<Value> {
    let work = app.state::<WorkState>();
    let (mut restored, _guard) = vault.with(&request.session, |ticket| {
        let preview = ticket.take_preview(request)?;
        let guard = if preview.mode == RestoreMode::Replace {
            let guard = work.try_begin_restore()?;
            ensure!(
                app.state::<Sessions>().lock().unwrap().is_empty(),
                "请先关闭活动会话"
            );
            guard
        } else {
            work.begin_backup()?
        };
        let mut state = hub.lock().unwrap();
        ensure!(
            ticket.start.elapsed().as_secs() < TTL,
            "备份页面已锁定，请重新验证"
        );
        let restored = apply_restore(&state.db, &preview, request)?;
        state.invalidate();
        Ok((restored, guard))
    })?;
    let transfers = app.state::<Transfers>();
    let stale = {
        let mut cached = transfers.lock().unwrap_or_else(|poisoned| {
            if let Some(warnings) = restored.result["warnings"].as_array_mut() {
                warnings.push(json!("文件传输缓存状态异常，已重新清理"));
            }
            poisoned.into_inner()
        });
        if request.mode == RestoreMode::Replace {
            std::mem::take(&mut *cached)
                .into_values()
                .collect::<Vec<_>>()
        } else {
            restored
                .affected
                .iter()
                .filter_map(|id| cached.remove(id))
                .collect()
        }
    };
    drop(stale);
    for id in restored.affected {
        plugin_windows::device_changed(app, &id);
    }
    // Keyring access may block. The Hub and Vault locks have been released.
    restored.result["needCredentials"] = json!(
        restored
            .credentials
            .into_iter()
            .filter_map(CredentialCheck::issue)
            .collect::<Vec<_>>()
    );
    Ok(restored.result)
}

fn pre_restore_snapshot(db: &Store) -> Result<PathBuf> {
    let source = db
        .db
        .path()
        .filter(|path| !path.is_empty())
        .context("安全快照需要磁盘数据库")?;
    let parent = Path::new(source).parent().context("找不到数据库目录")?;
    db.checkpoint(false)?;
    let dir = parent.join("pre-restore-backups");
    let _private = private_snapshot_dir(&dir).context("无法创建私有安全快照目录")?;
    let temp = tempfile::Builder::new()
        .prefix(".vacuum-")
        .tempfile_in(&dir)?
        .into_temp_path();
    let destination = temp.to_str().context("安全快照路径无效")?;
    db.db
        .execute("VACUUM INTO ?1", [destination])
        .context("无法写入还原前安全快照")?;
    {
        let checked = rusqlite::Connection::open_with_flags(
            destination,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let check: String = checked.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
        ensure!(check == "ok", "安全快照完整性检查失败");
    }
    fs::OpenOptions::new().write(true).open(&temp)?.sync_all()?;
    let utc_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    let path = dir.join(format!("auto-{utc_ms}-{}.sqlite", uid()));
    temp.persist_noclobber(&path).context("无法发布安全快照")?;
    #[cfg(unix)]
    if let Err(error) = _private.sync_all() {
        let _ = fs::remove_file(&path);
        return Err(error).context("无法同步安全快照目录");
    }
    Ok(path)
}

fn snapshot_timestamp(name: &str) -> Option<u128> {
    let (time, id) = name
        .strip_prefix("auto-")?
        .strip_suffix(".sqlite")?
        .split_once('-')?;
    let timestamp = time.parse::<u128>().ok()?;
    (timestamp.to_string() == time
        && id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
    .then_some(timestamp)
}

fn rotate_snapshots(published: &Path) -> Result<()> {
    let dir = published.parent().context("找不到安全快照目录")?;
    let _private = private_snapshot_dir(dir)?;
    let mut files = Vec::new();
    for entry in dir.read_dir()? {
        let entry = entry?;
        let Some(time) = entry.file_name().to_str().and_then(snapshot_timestamp) else {
            continue;
        };
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        if path != published && metadata.is_file() && !is_reparse(&metadata) {
            files.push((time, path));
        }
    }
    files.sort_unstable_by(|a, b| b.cmp(a));
    let mut last_error = None;
    for (_, path) in files.into_iter().skip(4) {
        if let Err(error) = fs::remove_file(path) {
            last_error = Some(error);
        }
    }
    if let Some(error) = last_error {
        return Err(error.into());
    }
    Ok(())
}

#[cfg(unix)]
fn is_reparse(metadata: &fs::Metadata) -> bool {
    metadata.is_symlink()
}

#[cfg(windows)]
fn is_reparse(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(unix)]
fn private_snapshot_dir(path: &Path) -> Result<File> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};

    let parent = path.parent().context("无效安全快照目录")?;
    let parent = fs::symlink_metadata(parent)?;
    let user = unsafe { libc::geteuid() };
    ensure!(
        parent.is_dir() && parent.uid() == user && parent.mode() & 0o022 == 0,
        "数据库目录权限不安全"
    );
    let created = match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
        Err(error) => return Err(error.into()),
    };
    let dir = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?;
    let metadata = dir.metadata()?;
    ensure!(
        metadata.uid() == user && metadata.mode() & 0o777 == 0o700,
        "安全快照目录权限不安全"
    );
    if created {
        File::open(path.parent().context("无效安全快照目录")?)?.sync_all()?;
    }
    Ok(dir)
}

#[cfg(windows)]
fn private_snapshot_dir(path: &Path) -> Result<File> {
    use std::{
        ffi::c_void,
        mem::{size_of, size_of_val},
        os::windows::{
            ffi::OsStrExt,
            fs::OpenOptionsExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr::{addr_of_mut, null_mut},
    };
    use windows_sys::Win32::{
        Security::*,
        Storage::FileSystem::*,
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };

    let check = |result| -> Result<()> {
        if result == 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(())
    };
    let parent = fs::symlink_metadata(path.parent().context("无效安全快照目录")?)?;
    ensure!(
        parent.is_dir() && !is_reparse(&parent),
        "数据库目录是重解析点"
    );
    let wide: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let inherit = CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE;
    // Each variable-length Win32 structure has an aligned buffer and is only
    // read after its API successfully initializes it.
    unsafe {
        let mut token = null_mut();
        check(OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY,
            &mut token,
        ))?;
        let token = OwnedHandle::from_raw_handle(token);
        let mut len = 0;
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut len);
        ensure!(
            len as usize >= size_of::<TOKEN_USER>(),
            "无法确定当前 Windows 用户"
        );
        let mut user = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
        check(GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            user.as_mut_ptr().cast(),
            len,
            &mut len,
        ))?;
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;

        let mut acl_bytes = [0u32; 32];
        let acl = acl_bytes.as_mut_ptr().cast::<ACL>();
        check(InitializeAcl(
            acl,
            size_of_val(&acl_bytes) as u32,
            ACL_REVISION,
        ))?;
        check(AddAccessAllowedAceEx(
            acl,
            ACL_REVISION,
            inherit,
            FILE_ALL_ACCESS,
            sid,
        ))?;
        let mut descriptor = SECURITY_DESCRIPTOR::default();
        let sd = addr_of_mut!(descriptor).cast::<c_void>();
        check(InitializeSecurityDescriptor(sd, 1))?;
        check(SetSecurityDescriptorOwner(sd, sid, 0))?;
        check(SetSecurityDescriptorDacl(sd, 1, acl, 0))?;
        check(SetSecurityDescriptorControl(
            sd,
            SE_DACL_PROTECTED,
            SE_DACL_PROTECTED,
        ))?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        if CreateDirectoryW(wide.as_ptr(), &attributes) == 0 {
            let error = io::Error::last_os_error();
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error.into());
            }
        }
        // Holding the folder handle excludes replacement while SQLite uses its path.
        let dir = fs::OpenOptions::new()
            .access_mode(READ_CONTROL | FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let metadata = dir.metadata()?;
        ensure!(
            metadata.is_dir() && !is_reparse(&metadata),
            "安全快照目录是重解析点"
        );
        let handle = dir.as_raw_handle();
        let info = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        let mut len = 0;
        GetKernelObjectSecurity(handle, info, null_mut(), 0, &mut len);
        ensure!(len != 0, "无法读取安全快照目录权限");
        let mut security = vec![0usize; (len as usize).div_ceil(size_of::<usize>())];
        let sd = security.as_mut_ptr().cast::<c_void>();
        check(GetKernelObjectSecurity(handle, info, sd, len, &mut len))?;
        let (mut owner, mut dacl, mut present, mut control, mut revision, mut defaulted) =
            (null_mut(), null_mut(), 0, 0, 0, 0);
        check(GetSecurityDescriptorOwner(sd, &mut owner, &mut defaulted))?;
        check(GetSecurityDescriptorControl(
            sd,
            &mut control,
            &mut revision,
        ))?;
        check(GetSecurityDescriptorDacl(
            sd,
            &mut present,
            &mut dacl,
            &mut defaulted,
        ))?;
        ensure!(
            !owner.is_null()
                && EqualSid(owner, sid) != 0
                && control & SE_DACL_PROTECTED != 0
                && present != 0
                && !dacl.is_null()
                && (*dacl).AceCount == 1,
            "安全快照目录权限不安全"
        );
        let (mut ace, mut expected) = (null_mut(), null_mut());
        check(GetAce(dacl, 0, &mut ace))?;
        check(GetAce(acl, 0, &mut expected))?;
        let header = *expected.cast::<ACE_HEADER>();
        ensure!(
            (*ace.cast::<ACE_HEADER>()).AceSize == header.AceSize
                && std::slice::from_raw_parts(ace.cast::<u8>(), header.AceSize.into())
                    == std::slice::from_raw_parts(expected.cast::<u8>(), header.AceSize.into()),
            "安全快照目录权限不安全"
        );
        Ok(dir)
    }
}

#[derive(Serialize, Deserialize)]
struct Schedule {
    target: Target,
    password: String,
    interval: u64,
}
impl Drop for Schedule {
    fn drop(&mut self) {
        self.password.zeroize();
    }
}
impl Schedule {
    fn seal(&self) -> Result<String> {
        protect(&Zeroizing::new(serde_json::to_string(self)?), true)
    }
    fn run(&mut self, hub: &Hub, sealed: &str) -> Result<()> {
        let bytes = archive(hub, &self.password)?;
        let file = name();
        if self.target.oauth() {
            oauth::login(&mut self.target, true, || true)?;
        }
        ensure!(
            hub.lock().unwrap().db.get("schedule")?.as_deref() == Some(sealed),
            "计划已取消"
        );
        if self.target.provider == "local" {
            save(&PathBuf::from(&self.target.endpoint).join(file), &bytes)
        } else {
            self.target.upload(&file, bytes, false)
        }
    }
}
fn status(db: &Store) -> Result<Value> {
    Ok(serde_json::from_str(
        &db.get("schedule_status")?.unwrap_or_else(|| "null".into()),
    )?)
}
fn tick(hub: &Hub, work: &WorkState) -> Result<()> {
    let (sealed, mut info) = {
        let db = &hub.lock().unwrap().db;
        let info = status(db)?;
        if !info["next"].as_u64().is_some_and(|next| next <= now()) {
            return Ok(());
        }
        (db.get("schedule")?.context("计划不存在")?, info)
    };
    let _guard = work.begin_backup()?;
    let mut schedule = None;
    let result = (|| -> Result<()> {
        let raw = Zeroizing::new(protect(&sealed, false)?);
        let mut job: Schedule = serde_json::from_str(&raw)?;
        let result = job.run(hub, &sealed);
        if job.target.oauth() {
            job.target.token.clear();
            schedule = Some(job.seal()?);
        }
        result
    })();
    let db = &hub.lock().unwrap().db;
    if db.get("schedule")?.as_deref() != Some(&sealed) {
        return Ok(());
    }
    let tx = db.db.unchecked_transaction()?;
    if let Some(new) = schedule {
        db.put("schedule", &new)?;
    }
    info["last"] = json!(now());
    info["next"] = json!(now() + info["interval"].as_u64().unwrap_or(24) * 3600);
    info["ok"] = json!(result.is_ok());
    info["error"] = json!(result.err().map(|e| e.to_string()));
    db.put("schedule_status", &info.to_string())?;
    db.log(
        "备份",
        "定时备份",
        if info["ok"] == true {
            "已完成"
        } else {
            "未完成，请在备份页查看"
        },
    )?;
    tx.commit()?;
    Ok(())
}
pub fn start(app: AppHandle, hub: Hub) {
    tauri::async_runtime::spawn(async move {
        let mut n = 0;
        let mut job: Option<tauri::async_runtime::JoinHandle<()>> = None;
        loop {
            let expired = {
                let v = app.state::<Vault>();
                let mut guard = v.0.lock().unwrap();
                if guard
                    .as_ref()
                    .is_some_and(|v| v.start.elapsed().as_secs() >= TTL)
                {
                    guard.take();
                    true
                } else {
                    false
                }
            };
            if expired {
                let _ = app.emit("backup-locked", ());
            }
            if n % 15 == 0 && job.as_ref().is_none_or(|j| j.inner().is_finished()) {
                let h = hub.clone();
                let app = app.clone();
                job = Some(tauri::async_runtime::spawn_blocking(move || {
                    let _ = tick(&h, &app.state::<WorkState>());
                }));
            }
            n = (n + 1) % 60;
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Device,
        store::{Access, Auth, Group, Mode, UiAccess},
    };

    fn request(preview: &Preview) -> Request {
        Request {
            mode: preview.mode,
            challenge: preview.challenge.clone(),
            confirm: "REPLACE".into(),
            ..Default::default()
        }
    }

    fn contents(db: &Store) -> Result<Vec<String>> {
        [
            "SELECT json_group_array(json_array(id,data,secret)) FROM devices ORDER BY rowid",
            "SELECT json_group_array(json_array(device,alias)) FROM unselected",
            "SELECT json_group_array(json_array(id,name,parent)) FROM device_groups",
            "SELECT json_group_array(json_array(key,value)) FROM settings",
            "SELECT json_group_array(json_array(day,remote,local)) FROM session_counts",
            "SELECT json_group_array(json_array(id,ts,device,action,result)) FROM audit",
            "SELECT json_group_array(json_array(rows,writes)) FROM temp.audit_counts",
        ]
        .into_iter()
        .map(|sql| Ok(db.db.query_row(sql, [], |r| r.get(0))?))
        .collect()
    }

    #[test]
    fn gate() {
        let v = Vault::default();
        let first = v.begin();
        let second = v.begin();
        assert!(!v.pending(first) && v.pending(second));
        v.clear();
        assert!(!v.pending(second));
        let check = || v.with("k", |_| Ok(()));
        assert!(check().is_err());
        *v.0.lock().unwrap() = Some(Ticket {
            id: "k".into(),
            start: Instant::now(),
            cloud: None,
            preview: None,
            preview_epoch: 0,
            public: None,
        });
        assert!(check().is_ok());
        assert!(v.with("other", |_| Ok(())).is_err());
        v.0.lock().unwrap().as_mut().unwrap().start -= Duration::from_secs(TTL);
        assert!(check().is_err());
        v.clear();
        assert!(check().is_err());
    }

    #[test]
    fn work_state_keeps_independent_guards_and_excludes_replace() -> Result<()> {
        let work = WorkState::default();
        assert!(!work.busy());
        work.set_ui_busy(true)?;
        let first = work.begin_backup()?;
        let second = work.begin_backup()?;
        assert!(work.try_begin_restore().is_err());
        work.set_ui_busy(false)?;
        drop(first);
        assert!(work.busy());
        #[cfg(windows)]
        assert!(work.0.lock().unwrap().handle.is_some());
        drop(second);
        assert!(!work.busy());
        #[cfg(windows)]
        assert!(work.0.lock().unwrap().handle.is_none());
        let restore = work.try_begin_restore()?;
        assert!(work.restoring());
        assert!(work.begin_backup().is_err());
        assert!(work.try_begin_restore().is_err());
        drop(restore);
        assert!(!work.busy());
        Ok(())
    }

    #[test]
    fn restore_tickets_bind_mode_challenge_choices_and_expiry() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let db = Store::open(&temp.path().join("devices.sqlite"))?;
        let vault = Vault::default();
        *vault.0.lock().unwrap() = Some(Ticket {
            id: "session".into(),
            start: Instant::now(),
            cloud: None,
            preview: None,
            preview_epoch: 0,
            public: None,
        });
        let prepare = || {
            vault.with("session", |ticket| {
                let preview = Preview::prepare(&db, RestoreMode::Replace, Snapshot::capture(&db)?)?;
                let request = request(&preview);
                ticket.preview = Some(preview);
                Ok(request)
            })
        };
        let take = |r: &Request| vault.with("session", |ticket| ticket.take_preview(r));
        assert_eq!(
            serde_json::from_str::<Request>("{}")?.mode,
            RestoreMode::Merge
        );
        assert!(serde_json::from_str::<Request>(r#"{"mode":"invalid"}"#).is_err());
        let mut r = prepare()?;
        r.challenge = "forgery".into();
        assert!(take(&r).is_err());
        let mut r = prepare()?;
        r.mode = RestoreMode::Merge;
        assert!(take(&r).is_err());
        let mut r = prepare()?;
        r.confirm = "replace".into();
        assert!(take(&r).is_err());
        let mut r = prepare()?;
        r.choices.insert("fake".into(), true);
        assert!(take(&r).is_err());
        let r = prepare()?;
        assert!(
            vault
                .with("other", |ticket| ticket.take_preview(&r))
                .is_err()
        );
        assert!(take(&r).is_ok());
        assert!(take(&r).is_err());
        let r = prepare()?;
        vault.with("session", |ticket| {
            ticket.cancel();
            Ok(())
        })?;
        assert!(take(&r).is_err());
        let r = prepare()?;
        vault.with("session", |ticket| {
            ticket.start -= Duration::from_secs(TTL);
            Ok(())
        })?;
        assert!(take(&r).is_err());
        assert!(!temp.path().join("pre-restore-backups").exists());
        Ok(())
    }

    #[test]
    fn replace_transaction_preserves_local_settings_and_strips_permissions() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let db = Store::open(&temp.path().join("devices.sqlite"))?;
        let source = Store::open(Path::new(":memory:"))?;
        let group = source.save_group(Group {
            id: String::new(),
            name: "parent".into(),
            parent: String::new(),
        })?;
        let child = source.save_group(Group {
            id: String::new(),
            name: "child".into(),
            parent: group.id,
        })?;
        let dev = db.save(
            Device {
                name: "keep-id".into(),
                host: "restore.test".into(),
                user: "demo".into(),
                port: 22,
                access: Access::All,
                ui_access: UiAccess::All,
                mode: Mode::Full,
                ..Default::default()
            },
            None,
        )?;
        let incoming = Device {
            group: child.id,
            auth: Auth::Password,
            ..dev.clone()
        };
        source.db.execute(
            "INSERT INTO devices VALUES(?,?,'')",
            rusqlite::params![dev.id, serde_json::to_string(&incoming)?],
        )?;
        db.db.execute(
            "UPDATE devices SET secret='old-local-ciphertext' WHERE id=?",
            [&dev.id],
        )?;
        let other = db.save(
            Device {
                name: "hidden".into(),
                host: "hidden.test".into(),
                ..Default::default()
            },
            None,
        )?;
        db.db
            .execute("INSERT INTO unselected VALUES(?,'hidden')", [&other.id])?;
        db.put("mcp_key", "local-token")?;
        db.put("schedule", "local-schedule")?;
        db.put("layout", "old-layout")?;
        db.put("recent", "old-recent")?;
        db.put("plugin_restore", "[]")?;
        db.put(
            "prefs",
            r#"{"font":20,"autoReconnect":true,"packs":[],"localOnly":true}"#,
        )?;
        source.put(
            "prefs",
            &json!({"approvalTtl":120,"font":16,"directories":{&dev.id:["/srv"]}}).to_string(),
        )?;
        let plugin = json!({"text":"retained-plugin","enabled":true,"scopes":{&dev.id:"bound","window":""},
            "mcp_scopes":[dev.id],"terminal_scopes":[dev.id], "revision":"old-revision"});
        db.put("tool:demo", &plugin.to_string())?;
        db.log("preexisting", "marker", "ok")?;
        db.session_opened(true)?;

        let initial = contents(&db)?;
        for mode in [RestoreMode::Merge, RestoreMode::Replace] {
            let preview = Preview::prepare(&db, mode, Snapshot::capture(&source)?)?;
            assert_eq!(preview.response()["localCounts"]["devices"], 1);
            assert_eq!(contents(&db)?, initial);
        }
        let preview = Preview::prepare(&db, RestoreMode::Replace, Snapshot::capture(&source)?)?;
        let mut invalid = request(&preview);
        invalid.confirm.clear();
        assert!(apply_restore(&db, &preview, &invalid).is_err());
        assert!(!temp.path().join("pre-restore-backups").exists());
        db.db
            .execute("UPDATE devices SET secret='changed' WHERE id=?", [&dev.id])?;
        assert!(apply_restore(&db, &preview, &request(&preview)).is_err());
        assert!(!temp.path().join("pre-restore-backups").exists());

        let preview = Preview::prepare(&db, RestoreMode::Replace, Snapshot::capture(&source)?)?;
        let before = contents(&db)?;
        db.db.execute_batch(
            "CREATE TRIGGER restore_fail BEFORE INSERT ON settings
            WHEN NEW.key='prefs' BEGIN SELECT RAISE(FAIL,'restore injected failure'); END;",
        )?;
        let Err(error) = apply_restore(&db, &preview, &request(&preview)) else {
            panic!("restore failure trigger did not run");
        };
        assert!(
            error.to_string().contains("restore injected failure"),
            "{error:#}"
        );
        assert_eq!(contents(&db)?, before);
        db.db.execute_batch("DROP TRIGGER restore_fail")?;

        let restored = apply_restore(&db, &preview, &request(&preview))?;
        assert_eq!(restored.result["added"], 1);
        assert_eq!(restored.result["mode"], "replace");
        assert!(
            restored.result["snapshotName"]
                .as_str()
                .and_then(snapshot_timestamp)
                .is_some()
        );
        let (new, secret) = db.device(&dev.id)?;
        assert_eq!(new.auth, Auth::Password);
        assert_eq!(new.access, Access::Off);
        assert_eq!(new.ui_access, UiAccess::Read);
        assert_eq!(new.mode, Mode::Ask);
        assert!(new.allow.is_empty() && new.root.is_empty() && secret.is_empty() && !new.saved);
        assert_eq!(
            restored
                .credentials
                .into_iter()
                .next()
                .unwrap()
                .issue()
                .unwrap()["reason"],
            "missing"
        );
        assert_eq!(db.groups()?.len(), 2);
        assert_eq!(db.get("mcp_key")?.as_deref(), Some("local-token"));
        assert_eq!(db.get("schedule")?.as_deref(), Some("local-schedule"));
        assert_eq!(db.get("recent")?, None);
        assert_eq!(db.get("layout")?, None);
        assert_eq!(db.activity()?[6]["remote"], 1);
        assert_eq!(
            db.db
                .query_row("SELECT count(*) FROM audit", [], |r| r.get::<_, i64>(0))?,
            2
        );
        let prefs: Value = serde_json::from_str(&db.get("prefs")?.unwrap())?;
        assert_eq!(prefs["localOnly"], true);
        assert_eq!(prefs["approvalTtl"], 120);
        assert!(prefs.get("autoReconnect").is_none());
        assert_eq!(prefs["directories"][&dev.id], json!(["/srv"]));
        let plugin: Value = serde_json::from_str(&db.get("tool:demo")?.unwrap())?;
        assert_eq!(plugin["text"], "retained-plugin");
        assert_eq!(plugin["scopes"], json!({"window":""}));
        assert_eq!(plugin["mcp_scopes"], json!([]));
        assert_eq!(plugin["terminal_scopes"], json!([]));
        assert_ne!(plugin["revision"], "old-revision");
        Ok(())
    }

    #[test]
    fn safety_snapshot_keeps_wal_data_rotates_and_refuses_invalid_directory() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("devices.sqlite");
        let db = Store::open(&path)?;
        let dir = temp.path().join("pre-restore-backups");
        let preview = Preview::prepare(&db, RestoreMode::Replace, Snapshot::capture(&db)?)?;
        fs::write(&dir, "blocks creation")?;
        let before = contents(&db)?;
        assert!(apply_restore(&db, &preview, &request(&preview)).is_err());
        assert_eq!(contents(&db)?, before);
        fs::remove_file(&dir)?;
        fs::create_dir(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o755))?;
        }
        assert!(apply_restore(&db, &preview, &request(&preview)).is_err());
        assert!(fs::read_dir(&dir)?.next().is_none());
        assert_eq!(contents(&db)?, before);
        fs::remove_dir(&dir)?;

        db.put("test", "prior")?;
        let reader = rusqlite::Connection::open(&path)?;
        reader.execute_batch("BEGIN; SELECT * FROM settings;")?;
        db.put("test", "latest")?;
        let mut paths = Vec::new();
        for i in 0..7 {
            let published = pre_restore_snapshot(&db)?;
            if i == 0 {
                fs::write(dir.join("keep.txt"), "unrelated")?;
                fs::write(dir.join("auto-012-invalid.sqlite"), "unrelated")?;
                fs::create_dir(dir.join(format!("auto-1-{}.sqlite", uid())))?;
            }
            rotate_snapshots(&published)?;
            paths.push(published);
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(paths.iter().filter(|path| path.is_file()).count(), 5);
        assert!(paths.last().unwrap().is_file());
        assert_eq!(fs::read_dir(&dir)?.count(), 8);
        drop(reader);
        drop(db);
        for path in paths.into_iter().filter(|path| path.is_file()) {
            let restored = rusqlite::Connection::open_with_flags(
                path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?;
            assert_eq!(
                restored.query_row("SELECT value FROM settings WHERE key='test'", [], |r| {
                    r.get::<_, String>(0)
                })?,
                "latest"
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&dir)?.permissions().mode() & 0o777, 0o700);
            for entry in fs::read_dir(&dir)? {
                let entry = entry?;
                if entry.file_type()?.is_file()
                    && entry
                        .file_name()
                        .to_str()
                        .and_then(snapshot_timestamp)
                        .is_some()
                {
                    assert_eq!(entry.metadata()?.permissions().mode() & 0o777, 0o600);
                }
            }
        }
        Ok(())
    }
    #[cfg(windows)]
    #[test]
    fn schedule_local() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let db = Store::open(&temp.path().join("source.db"))?;
        let dir = temp.path().join("out");
        std::fs::create_dir(&dir)?;
        let job = Schedule {
            target: Target {
                provider: "local".into(),
                endpoint: dir.to_str().unwrap().into(),
                ..Default::default()
            },
            password: "long-test-only".into(),
            interval: 1,
        };
        let sealed = job.seal()?;
        assert!(!sealed.contains("long-test-only"));
        db.put("schedule", &sealed)?;
        db.put("schedule_status", r#"{"next":1,"interval":1}"#)?;
        let h = std::sync::Arc::new(Mutex::new(crate::Backend::new(db)?));
        let work = WorkState::default();
        tick(&h, &work)?;
        tick(&h, &work)?;
        let paths = std::fs::read_dir(dir)?.collect::<Vec<_>>();
        assert_eq!(paths.len(), 1);
        let path = paths[0].as_ref().unwrap().path();
        assert!(save(&path, b"another").is_err());
        let data = tern_backup::open(std::fs::read(path)?, &job.password)?;
        let snap: Snapshot = serde_json::from_slice(&data)?;
        snap.validate()?;
        Ok(())
    }
}

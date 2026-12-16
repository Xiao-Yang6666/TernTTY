mod cloud;
mod identity;
mod oauth;
mod snapshot;
use crate::{
    Hub, IpcResult, Store,
    store::{now, protect},
    uid,
};
use anyhow::{Context, Result, bail, ensure};
use cloud::Target;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use snapshot::Snapshot;
use std::{
    collections::HashMap,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroizing;

const TTL: u64 = 300;
struct Ticket {
    id: String,
    start: Instant,
    cloud: Option<Target>,
    preview: Option<(String, Snapshot, Value)>,
    public: Option<(String, Target, String, Vec<u8>)>,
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
    choices: HashMap<String, bool>,
    interval: u64,
}
fn archive(hub: &Hub, password: &str) -> Result<Vec<u8>> {
    let snapshot = Snapshot::capture(&hub.lock().unwrap().db)?;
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
    valid()?;
    let pw = Zeroizing::new(r.password);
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
            let mut preview = snapshot.preview(&hub.lock().unwrap().db)?;
            vault.with(&r.session, |s| {
                let id = uid();
                s.preview = Some((id.clone(), snapshot, preview["conflicts"].clone()));
                preview["challenge"] = json!(id);
                Ok(preview)
            })
        }
        "merge" => vault.with(&r.session, |s| {
            let (id, snap, conflicts) = s.preview.as_ref().context("请重新预览")?;
            ensure!(id == &r.challenge, "预览已过期");
            let mut state = hub.lock().unwrap();
            let result = snap.merge(&state.db, Some((conflicts, &r.choices)))?;
            state.invalidate();
            s.preview = None;
            Ok(result)
        }),
        "cancel" => vault.with(&r.session, |s| {
            s.preview = None;
            s.public = None;
            Ok(Value::Null)
        }),
        "status" => status(&hub.lock().unwrap().db),
        "disable" => {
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
#[derive(Serialize, Deserialize)]
struct Schedule {
    target: Target,
    password: String,
    interval: u64,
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
fn tick(hub: &Hub) -> Result<()> {
    let (sealed, mut info) = {
        let db = &hub.lock().unwrap().db;
        let info = status(db)?;
        if !info["next"].as_u64().is_some_and(|next| next <= now()) {
            return Ok(());
        }
        (db.get("schedule")?.context("计划不存在")?, info)
    };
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
                job = Some(tauri::async_runtime::spawn_blocking(move || {
                    let _ = tick(&h);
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
            public: None,
        });
        assert!(check().is_ok());
        assert!(v.with("other", |_| Ok(())).is_err());
        v.0.lock().unwrap().as_mut().unwrap().start -= Duration::from_secs(TTL);
        assert!(check().is_err());
        v.clear();
        assert!(check().is_err());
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
        tick(&h)?;
        tick(&h)?;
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

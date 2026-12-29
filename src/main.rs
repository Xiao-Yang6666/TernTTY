#![cfg_attr(windows, windows_subsystem = "windows")]
mod appearance;
#[cfg(windows)]
mod approval_notify;
mod backup;
mod docker;
mod docker_logs;
mod folder_copy;
mod local_files;
mod mcp;
mod plugin_windows;
mod plugins;
mod policy;
mod providers;
mod sftp;
#[cfg(test)]
mod smoke;
mod ssh;
mod store;
#[cfg(windows)]
mod terminal;
#[cfg(unix)]
#[path = "terminal_unix.rs"]
mod terminal;
mod updates;
mod workspace;

use anyhow::{Context, Result, bail, ensure};
use mcp::{Backend, Hub};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use store::{Device, Store, uid};
use tauri::{
    Emitter, Manager, State,
    ipc::{Channel, Response},
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

type Sessions = Arc<Mutex<HashMap<String, terminal::Session>>>;
struct IdleSftp {
    device: Device,
    secret: String,
    client: sftp::Sftp,
    last_used: Instant,
}
type Transfers = Arc<Mutex<HashMap<String, IdleSftp>>>;
type Listings = Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>;
type IpcResult<T> = Result<T, String>;
fn err(error: anyhow::Error) -> String {
    format!("{error:#}")
}

#[tauri::command]
fn control(app: tauri::AppHandle, hub: State<Hub>, op: String, data: Value) -> IpcResult<Value> {
    let changed = match op.as_str() {
        "save" | "save_credential" => data["device"]["id"]
            .as_str()
            .or_else(|| data["id"].as_str()),
        "delete" => data["id"].as_str(),
        _ => None,
    }
    .map(str::to_owned);
    let result = manage(&hub, &op, data).map_err(err)?;
    if let Some(id) = changed {
        plugin_windows::device_changed(&app, &id);
    }
    Ok(result)
}
fn manage(hub: &Hub, op: &str, mut data: Value) -> Result<Value> {
    // Keep the legacy Store entry points available to older embedders while
    // the UI path uses the pre-scanned variants below.
    let _ = Store::aliases as fn(&Store) -> Result<Vec<String>>;
    let _ = Store::import as fn(&Store, Vec<String>, &str) -> Result<Vec<Device>>;
    // SSH config scanning is intentionally completed before taking the database lock.
    let scanned_aliases = if matches!(op, "aliases" | "import") {
        Some(Store::scan_aliases()?)
    } else {
        None
    };
    let mut app = hub.lock().unwrap();
    let id = data["id"].as_str().unwrap_or_default();
    match op {
        "welcome_done" => {
            app.db.put("welcome", "0")?;
            Ok(Value::Null)
        }
        "mcp_start" => {
            let enabled = data["enabled"] == true;
            app.db.put("mcp_start", if enabled { "1" } else { "0" })?;
            app.set_enabled(enabled, false)?;
            Ok(Value::Null)
        }
        "snapshot" => {
            let setting = |key: &str| -> Result<Option<Value>> {
                Ok(app.db.get(key)?.and_then(|s| serde_json::from_str(&s).ok()))
            };
            let startup = app.db.get("mcp_start")?;
            Ok(json!({
                "version": env!("CARGO_PKG_VERSION"),
                "platform": std::env::consts::OS,
                "firstRun": app.db.get("welcome")?.as_deref() == Some("1"),
                "background": std::env::args().any(|a| a == "--background"),
                "mcpStart": startup.as_deref().map_or(app.enabled, |v| v=="1"),
                "enabled": app.enabled,
                "error": app.error,
                "endpoint": mcp::endpoint(),
                "allow": policy::templates(),
                "manage": policy::MANAGE,
                "devices": app.db.devices()?,
                "folders": app.db.groups()?,
                "tools": plugins::list(&app.db)?,
                "restorePlugins": setting("plugin_restore")?,
                "prefs": setting("prefs")?,
                "recent": setting("recent")?,
                "layout": setting("layout")?
            }))
        }
        "clear_recent" => {
            app.db.put("recent", "[]")?;
            Ok(Value::Null)
        }
        "remember" => {
            if id != "@local" && id != "@wsl" {
                app.db.device(id)?;
            }
            let mut history = app
                .db
                .get("recent")?
                .and_then(|v| serde_json::from_str::<Vec<Value>>(&v).ok())
                .unwrap_or_default();
            history.retain(|v| v["id"] != id);
            history.insert(0, json!({"id":id,"at":store::now()}));
            history.truncate(12);
            app.db.put("recent", &serde_json::to_string(&history)?)?;
            Ok(Value::Array(history))
        }
        "prefs" | "layout" => {
            if op == "prefs" && data.get("approvalTtl").is_some() {
                let ttl = data["approvalTtl"]
                    .as_u64()
                    .context("审批有效期必须是整数秒")?;
                ensure!(
                    (30..=mcp::MAX_APPROVAL_TTL).contains(&ttl),
                    "审批有效期需为 30..300 秒"
                );
            }
            app.db.put(op, &data.to_string())?;
            Ok(Value::Null)
        }
        "queue" => {
            let mut requests: Vec<_> = app.pending.values().map(|item| item.info.clone()).collect();
            requests.sort_by_key(|item| item["order"].as_u64());
            Ok(Value::Array(requests))
        }
        "audit" => app.db.history(),
        "activity" => Ok(json!(app.db.activity()?)),
        "save" => {
            let dev: Device = serde_json::from_value(data["device"].clone())?;
            let dev = app
                .db
                .save(dev, data["password"].as_str().map(str::to_owned))?;
            app.invalidate();
            app.db.log(
                &dev.name,
                "保存设备权限",
                &format!(
                    "页面 {:?} / MCP {:?} ({:?})",
                    dev.ui_access, dev.access, dev.mode
                ),
            )?;
            Ok(json!(dev))
        }
        "save_credential" => {
            let submitted: Device = serde_json::from_value(data["device"].clone())?;
            let password = data["password"]
                .take()
                .as_str()
                .context("缺少凭据")?
                .to_owned();
            ensure!(!password.is_empty(), "凭据不能为空");
            let (current, _) = app.db.device(&submitted.id)?;
            ensure!(
                current.same_connection(&submitted) && current.auth == submitted.auth,
                "设备目标已变化"
            );
            let saved = app.db.save(current, Some(password))?;
            app.invalidate();
            app.db.log(&saved.name, "保存凭据", "凭据已更新")?;
            Ok(json!(saved))
        }
        "delete" => {
            app.db.remove_device(id)?;
            app.invalidate();
            Ok(Value::Null)
        }
        "aliases" => Ok(json!(
            app.db
                .filter_aliases(scanned_aliases.context("缺少 SSH 配置扫描")?)?
        )),
        "import" => Ok(json!(app.db.import_scanned(
            serde_json::from_value(data["aliases"].clone())?,
            data["group"].as_str().unwrap_or_default(),
            scanned_aliases.context("缺少 SSH 配置扫描")?,
        )?)),
        "save_group" => Ok(json!(app.db.save_group(serde_json::from_value(data)?)?)),
        "remove_group" => Ok(json!(app.db.remove_group(id)?)),
        "organize" => {
            app.db.organize(
                &serde_json::from_value::<Vec<String>>(data["ids"].clone())?,
                data["group"].as_str(),
                data["favorite"].as_bool(),
            )?;
            Ok(Value::Null)
        }
        "permission" => {
            let dev: Device = serde_json::from_value(data["device"].clone())?;
            let action: policy::Action = serde_json::from_value(data["action"].clone())?;
            let mut verdict = json!(policy::decide(&dev, &action));
            if matches!(action, policy::Action::RunShell { .. }) && verdict["decision"] != "deny" {
                verdict["preview"] = action.approval_preview()["command"].clone();
            }
            Ok(verdict)
        }
        "respond" => {
            app.answer(id, data["approve"] == true)?;
            Ok(Value::Null)
        }
        "toggle" => {
            app.set_enabled(data["enabled"] == true, data["rotate"] == true)?;
            Ok(Value::Null)
        }
        "config" => {
            ensure!(app.error.is_empty(), "MCP 端口占用");
            if data["type"] == "stdio" {
                Ok(
                    json!({"mcpServers":{"terntty":{"command":std::env::current_exe()?,"args":["mcp"],"env":{"SSH_AS_TOKEN":app.token}}}}),
                )
            } else {
                Ok(
                    json!({"mcpServers":{"terntty":{"url":mcp::endpoint(),"headers":{"Authorization":format!("Bearer {}",app.token)}}}}),
                )
            }
        }
        _ => bail!("无效操作"),
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TmuxInput {
    Legacy(bool),
    Spec {
        enabled: bool,
        #[serde(default)]
        key: Option<String>,
    },
}

impl From<TmuxInput> for ssh::TmuxSpec {
    fn from(value: TmuxInput) -> Self {
        match value {
            TmuxInput::Legacy(enabled) => Self { enabled, key: None },
            TmuxInput::Spec { enabled, key } => Self { enabled, key },
        }
    }
}

#[tauri::command]
async fn open_session(
    app: tauri::AppHandle,
    hub: State<'_, Hub>,
    sessions: State<'_, Sessions>,
    device: String,
    size: [u16; 2],
    tmux: TmuxInput,
    output: Channel<Response>,
) -> IpcResult<String> {
    let wsl = device == "@wsl";
    let target = if device.is_empty() || wsl {
        None
    } else {
        Some(hub.lock().unwrap().db.device(&device).map_err(err)?)
    };
    let id = uid();
    let state = sessions.inner().clone();
    let key = id.clone();
    let mut guard = sessions.lock().unwrap();
    let prompt = if device.is_empty() {
        hub.lock()
            .unwrap()
            .db
            .get("prefs")
            .map_err(err)?
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v["prompt"].as_str().map(str::to_owned))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let session = terminal::start(target, wsl, &prompt, size, tmux, output, move |code| {
        let old = state.lock().unwrap().remove(&key);
        drop(old);
        plugin_windows::disconnected(&app, &key);
        let _ = app.emit("session-end", json!({"id":key,"code":code}));
    })
    .map_err(err)?;
    guard.insert(id.clone(), session);
    let _ = hub
        .lock()
        .unwrap()
        .db
        .session_opened(!device.is_empty() && !wsl);
    Ok(id)
}

static PLUGIN_ALERTS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[tauri::command]
fn plugin_badge(count: usize) {
    PLUGIN_ALERTS.store(count, std::sync::atomic::Ordering::Relaxed);
}

#[tauri::command]
async fn monitor(
    sessions: State<'_, Sessions>,
    id: String,
    enabled: bool,
    channel: Channel<Value>,
) -> IpcResult<()> {
    sessions
        .lock()
        .unwrap()
        .get_mut(&id)
        .ok_or("会话已断开")?
        .workspace
        .monitor(enabled.then_some(channel))
        .map_err(err)
}
#[tauri::command]
async fn tunnel(
    sessions: State<'_, Sessions>,
    id: String,
    local: u16,
    remote: Option<u16>,
    channel: Channel<Value>,
) -> IpcResult<()> {
    sessions
        .lock()
        .unwrap()
        .get_mut(&id)
        .ok_or("会话已断开")?
        .workspace
        .tunnel(local, remote, channel)
        .map_err(err)
}

#[tauri::command]
fn input(sessions: State<Sessions>, id: String, text: String) -> IpcResult<()> {
    let guard = sessions.lock().unwrap();
    guard
        .get(&id)
        .ok_or("会话已断开")?
        .write(text.into_bytes())
        .map_err(err)
}
#[tauri::command]
fn resize(sessions: State<Sessions>, id: String, cols: u16, rows: u16) -> IpcResult<()> {
    let guard = sessions.lock().unwrap();
    guard
        .get(&id)
        .ok_or("会话已断开")?
        .resize(cols, rows)
        .map_err(err)
}
#[tauri::command]
async fn close_session(
    app: tauri::AppHandle,
    sessions: State<'_, Sessions>,
    id: String,
) -> IpcResult<()> {
    let old = sessions.lock().unwrap().remove(&id);
    plugin_windows::disconnected(&app, &id);
    tauri::async_runtime::spawn_blocking(move || drop(old));
    Ok(())
}

#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct FileRequest {
    resource: Option<plugins::resources::Target>,
    ticket: String,
    dropped: bool,
    folder: bool,
    replace: bool,
    expected: Option<String>,
    device: String,
    op: String,
    path: String,
    local: Option<String>,
    content: String,
    to: String,
}
#[tauri::command]
fn cancel_listing(listings: State<Listings>, ticket: String) {
    if let Some(cancel) = listings.lock().unwrap().remove(&ticket) {
        let _ = cancel.send(());
    }
}

#[tauri::command]
async fn files(
    app: tauri::AppHandle,
    hub: State<'_, Hub>,
    transfers: State<'_, Transfers>,
    listings: State<'_, Listings>,
    drops: State<'_, local_files::DropFile>,
    request: FileRequest,
    progress: Channel<Value>,
) -> IpcResult<Value> {
    let ticket = request.ticket.clone();
    let listing = request.op == "list";
    let transfer = matches!(request.op.as_str(), "upload" | "download");
    let resource_transfer = transfer && request.resource.is_some();
    let task = async {
        let mut request = request;
        let container = request.resource.take();
        let FileRequest {
            device,
            op,
            path,
            content,
            expected,
            local,
            to,
            ..
        } = request;
        let (dev, secret) = hub.lock().unwrap().db.device(&device)?;
        ensure!(!path.contains('\0') && !to.contains('\0'), "路径无效");
        let _staged;
        let local = if request.dropped {
            ensure!(op == "upload", "仅允许上传");
            let (id, file) = drops.0.lock().unwrap().take().context("缺少待上传文件")?;
            ensure!(ticket == id, "任务编号无效");
            _staged = file;
            Some(_staged.path().to_str().context("临时目录无效")?.to_owned())
        } else {
            local
        };
        if transfer {
            let local_path = std::path::Path::new(local.as_deref().context("请指定本机文件")?);
            ensure!(
                local_path.is_absolute() && !ticket.is_empty(),
                "本机路径或任务编号无效"
            );
            if request.folder {
                ensure!(!request.dropped && !request.replace, "目录不能覆盖已有目标");
            } else if op == "upload" {
                ensure!(
                    std::fs::symlink_metadata(local_path)?.is_file(),
                    "只能上传普通文件"
                );
            }
        }
        if let Some(target) = container {
            ensure!(!request.folder, "容器暂只支持单文件和多选文件传输");
            let file = plugins::resources::File {
                op,
                path,
                to,
                content,
                expected,
                replace: request.replace,
                local,
            };
            return target.files(&app, &device, file, progress).await;
        }
        let cached = transfers.lock().unwrap().remove(&device);
        let mut client = match cached {
            Some(idle)
                if idle.device.same_connection(&dev)
                    && idle.secret == secret
                    && idle.last_used.elapsed() < Duration::from_secs(120) =>
            {
                idle.client
            }
            _ => sftp::Sftp::connect(&dev, &secret).await?,
        };
        if transfer && !request.folder {
            client.allow_resume(&dev, &secret);
        }
        let last = Mutex::new(Instant::now());
        let update = |bytes: u64| -> Result<()> {
            ensure!(
                !transfer || listings.lock().unwrap().contains_key(&ticket),
                "已取消传输"
            );
            let mut timestamp = last.lock().unwrap();
            if timestamp.elapsed() > Duration::from_millis(150) {
                let _ = progress.send(json!(bytes));
                *timestamp = Instant::now();
            }
            Ok(())
        };
        let response = match op.as_str() {
            "list" => {
                let _ = progress.send(json!({"stage":"directory"}));
                let mut count = 0usize;
                let resolved = client
                    .list_pages(&path, |resolved, entries| {
                        count += entries.len();
                        let _ = progress.send(json!({"path":resolved,"entries":entries}));
                    })
                    .await?;
                let _ = progress.send(json!({"stage":"done"}));
                Ok(json!({"path":resolved,"count":count}))
            }
            "download" | "upload" if request.folder => {
                folder_copy::transfer(
                    &mut client,
                    &path,
                    local.as_deref().context("请选择目录")?,
                    op == "upload",
                    update,
                )
                .await
            }
            "read" | "download" => {
                let mut data = client
                    .read_to(
                        &path,
                        local.as_deref(),
                        sftp::TEXT_LIMIT,
                        op == "download" && request.replace,
                        update,
                    )
                    .await?;
                if op == "read" {
                    data["revision"] = json!(sftp::text_revision(
                        data["content"].as_str().context("读取文本失败")?
                    ));
                }
                Ok(data)
            }
            "write" | "upload" | "create" => {
                let guard = if op == "write" {
                    ensure!(
                        local.is_none()
                            && content.len() <= sftp::TEXT_LIMIT
                            && !content.contains('\0'),
                        "仅能保存 2 MiB 以内的 UTF-8 文本"
                    );
                    Some(expected.as_deref().context("缺少文件版本，请重新打开")?)
                } else {
                    None
                };
                let mut data = client
                    .write(
                        &path,
                        local.as_deref(),
                        &content,
                        op == "write" || (op == "upload" && request.replace),
                        guard,
                        update,
                    )
                    .await?;
                if guard.is_some() {
                    data["revision"] = json!(sftp::text_revision(&content));
                }
                Ok(data)
            }
            _ => client.change(&op, &path, &to).await,
        };
        client.finish_transfer();
        if response.is_ok() {
            transfers.lock().unwrap().insert(
                device,
                IdleSftp {
                    device: dev,
                    secret,
                    client,
                    last_used: Instant::now(),
                },
            );
        }
        response
    };
    if !listing && !transfer {
        return task.await.map_err(err);
    }
    let (cancel, cancelled) = tokio::sync::oneshot::channel();
    listings.lock().unwrap().insert(ticket.clone(), cancel);
    let result = if transfer && !resource_transfer {
        task.await.map_err(err)
    } else {
        tokio::select! {
            _=cancelled => Err("已取消读取".to_string()),
            result=tokio::time::timeout(Duration::from_secs(60),task)=>result.context("目录读取超时，请重试").and_then(|v|v).map_err(err),
        }
    };
    listings.lock().unwrap().remove(&ticket);
    result
}

fn show(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}
#[cfg(unix)]
fn single_instance() -> Result<Option<std::fs::File>> {
    let dir = dirs::data_local_dir()
        .context("无法找到用户配置目录")?
        .join("SSH-AS");
    std::fs::create_dir_all(&dir)?;
    let lock = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("instance.lock"))?;
    match lock.try_lock() {
        Ok(()) => Ok(Some(lock)),
        Err(std::fs::TryLockError::WouldBlock) => {
            std::fs::write(dir.join("show.request"), [])?;
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}
#[cfg(windows)]
fn single_instance() -> Result<Option<std::os::windows::io::OwnedHandle>> {
    use std::{
        os::windows::io::{FromRawHandle, OwnedHandle},
        ptr::null,
    };
    use windows_sys::Win32::{
        Foundation::{ERROR_ALREADY_EXISTS, GetLastError},
        System::Threading::CreateMutexW,
        UI::WindowsAndMessaging::*,
    };
    let instance = if cfg!(debug_assertions) {
        "Local\\app.ssh-as.dev"
    } else {
        "Local\\app.ssh-as.desktop"
    };
    let name: Vec<u16> = instance.encode_utf16().chain([0]).collect();
    unsafe {
        let handle = CreateMutexW(null(), 0, name.as_ptr());
        let status = GetLastError();
        ensure!(!handle.is_null(), "无法创建应用互斥锁");
        let guard = OwnedHandle::from_raw_handle(handle);
        if status != ERROR_ALREADY_EXISTS {
            return Ok(Some(guard));
        }
        let title: Vec<u16> = "TernTTY".encode_utf16().chain([0]).collect();
        let window = FindWindowW(null(), title.as_ptr());
        if !window.is_null() {
            ShowWindowAsync(window, SW_RESTORE);
            SetForegroundWindow(window);
        }
        Ok(None)
    }
}

#[tauri::command]
fn work_pending(work: State<backup::WorkState>, pending: bool) -> IpcResult<()> {
    work.set_ui_busy(pending).map_err(err)?;
    Ok(())
}
#[tauri::command]
fn quit_confirmed(app: tauri::AppHandle) {
    app.exit(0)
}

#[tauri::command]
async fn terminal_view(app: tauri::AppHandle, token: String) -> IpcResult<()> {
    let id = uuid::Uuid::parse_str(&token).map_err(|_| "窗口编号无效")?;
    let label = format!("terminal-{id}");
    if let Some(win) = app.get_webview_window(&label) {
        win.unminimize()
            .and_then(|_| win.set_focus())
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::App("mirror.html".into()))
        .title("TernTTY · 终端")
        .inner_size(880., 560.)
        .min_inner_size(420., 260.)
        .initialization_script(format!("window.terminalView='{id}';"))
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn open_http(url: String) -> IpcResult<()> {
    let dest = tauri::Url::parse(&url).map_err(|_| "无效网址")?;
    if !matches!(dest.scheme(), "http" | "https")
        || !dest.has_host()
        || !dest.username().is_empty()
        || dest.password().is_some()
    {
        return Err("仅支持 HTTP 或 HTTPS 链接".into());
    }
    webbrowser::open(dest.as_str()).map_err(|e| e.to_string())
}

fn app_commands() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        plugin_windows::open_plugin_window,
        plugin_windows::plugin_context,
        control,
        startup,
        work_pending,
        quit_confirmed,
        terminal_view,
        open_http,
        backup::backup_unlock,
        backup::backup_lock,
        backup::backup_action,
        appearance::frame,
        appearance::window_style,
        appearance::import_pack,
        appearance::export_palette,
        appearance::export_logs,
        plugins::plugin_info,
        plugins::plugin_manage,
        plugins::plugin_catalog,
        updates::check_update,
        updates::update_status,
        updates::apply_update,
        updates::restart_for_update,
        updates::releases_page,
        plugins::run_plugin,
        plugins::live::follow_logs,
        plugins::live::stop_follow,
        plugin_badge,
        open_session,
        plugins::resources::resource_terminal,
        monitor,
        tunnel,
        input,
        resize,
        close_session,
        cancel_listing,
        local_files::stage_drop,
        local_files::local_files,
        files
    ]
}

fn with_window_handlers(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .on_window_event(|win, event| {
            if win.label() != "main" {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    if let Some(token) = win.label().strip_prefix("terminal-") {
                        let _ = win.emit_to("main", "terminal-closed", token);
                    }
                    win.state::<plugin_windows::Windows>().forget(win.label());
                }
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if win.state::<backup::WorkState>().busy() {
                    let _ = win.emit("work-busy", true);
                    return;
                }
                #[cfg(windows)]
                if upgrade_exit_requested() {
                    win.app_handle().exit(0);
                    return;
                }
                win.state::<backup::Vault>().clear();
                let _ = win.emit("backup-locked", ());
                let _ = win.hide();
            }
        })
        .invoke_handler({
            let handler = app_commands();

            move |ipc: tauri::ipc::Invoke| {
                if !plugin_windows::allowed(ipc.message.webview().label(), ipc.message.command()) {
                    ipc.resolver.reject("插件窗口不能访问此接口");
                    return true;
                }
                handler(ipc)
            }
        })
}

#[cfg(windows)]
fn upgrade_exit_requested() -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        EVENT_MODIFY_STATE, OpenEventW, WaitForSingleObject,
    };
    let name: Vec<u16> = format!("Local\\TernTTY.Upgrade.{}", std::process::id())
        .encode_utf16()
        .chain([0])
        .collect();
    unsafe {
        let event = OpenEventW(EVENT_MODIFY_STATE | 0x0010_0000, 0, name.as_ptr());
        if event.is_null() {
            return false;
        }
        let signaled = WaitForSingleObject(event, 0) == WAIT_OBJECT_0;
        CloseHandle(event);
        signaled
    }
}

fn run() -> Result<()> {
    let Some(_instance) = single_instance()? else {
        return Ok(());
    };
    updates::cleanup_old_ota_backups();
    let portable = std::env::current_exe()?
        .parent()
        .unwrap()
        .join("portable-data");
    let dir = if portable.is_dir() {
        portable
    } else {
        dirs::data_local_dir()
            .context("无法找到用户配置目录")?
            .join(if cfg!(debug_assertions) {
                "SSH-AS-Dev"
            } else {
                "SSH-AS"
            })
    };
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("devices.sqlite");
    let fresh = !path.exists();
    let store = Store::open(&path)?;
    if fresh {
        store.put("welcome", "1")?;
    }
    let hub = Arc::new(Mutex::new(Backend::new(store)?));
    let transfers = Transfers::default();
    with_window_handlers(tauri::Builder::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("TernTTY")
                .arg("--background")
                .build(),
        )
        .manage(backup::Vault::default())
        .manage(backup::WorkState::default())
        .manage(hub.clone())
        .manage(Sessions::default())
        .manage(plugins::Jobs::default())
        .manage(plugins::live::Live::default())
        .manage(updates::Pending::default())
        .manage(plugin_windows::Windows::default())
        .manage(local_files::DropFile::default())
        .manage(Listings::default())
        .manage(transfers.clone())
        .setup(move |app| {
            if std::env::args().any(|a| a == "--background")
                && hub.lock().unwrap().db.get("welcome")?.as_deref() != Some("1")
            {
                app.get_webview_window("main").unwrap().hide()?;
            }
            backup::start(app.handle().clone(), hub.clone());
            let open = MenuItem::with_id(app, "open", "打开 TernTTY", true, None::<&str>)?;
            let approvals = MenuItem::with_id(app, "approvals", "查看待审批", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出并断开连接", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &approvals, &quit])?;
            let tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("TernTTY")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show(app),
                    "approvals" => {
                        show(app);
                        let _ = app.emit_to("main", "open-approvals", ());
                    }
                    "quit" => {
                        show(app);
                        let _ = app.emit_to("main", "quit-request", ());
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show(tray.app_handle())
                    }
                })
                .build(app)?;
            #[cfg(windows)]
            app.manage(approval_notify::ApprovalNotifier::start(
                app.handle().clone(),
            ));
            tauri::async_runtime::spawn(mcp::serve(hub.clone()));
            let normal = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            let pending = tauri::image::Image::from_bytes(include_bytes!("../icons/pending.png"))?;
            let handle = app.handle().clone();
            let poll_hub = hub.clone();
            tauri::async_runtime::spawn(async move {
                let mut previous_ids: Vec<String> = vec![];
                let mut previous_alerts = 0;
                loop {
                    tokio::time::sleep(Duration::from_millis(700)).await;
                    #[cfg(unix)]
                    if let Some(dir) = dirs::data_local_dir()
                        && std::fs::remove_file(dir.join("SSH-AS/show.request")).is_ok()
                    {
                        show(&handle)
                    }
                    let ids = {
                        let app = poll_hub.lock().unwrap();
                        let mut ids: Vec<_> = app
                            .pending
                            .values()
                            .map(|item| {
                                (
                                    item.info["order"].as_u64().unwrap_or_default(),
                                    item.info["id"].as_str().unwrap_or_default().to_owned(),
                                )
                            })
                            .collect();
                        ids.sort_by_key(|(order, _)| *order);
                        ids.into_iter().map(|(_, id)| id).collect::<Vec<_>>()
                    };
                    let count = ids.len();
                    let alerts = PLUGIN_ALERTS.load(std::sync::atomic::Ordering::Relaxed);
                    if ids == previous_ids && alerts == previous_alerts {
                        continue;
                    }
                    previous_ids = ids.clone();
                    previous_alerts = alerts;
                    let tooltip = if alerts > 0 {
                        format!("TernTTY · {alerts} 条插件提醒 · {count} 个操作待审批")
                    } else if count == 0 {
                        "TernTTY".into()
                    } else {
                        format!("TernTTY · {count} 个操作待审批")
                    };
                    let _ = tray.set_tooltip(Some(tooltip));
                    let _ = tray.set_icon(Some(if count == 0 && alerts == 0 {
                        normal.clone()
                    } else {
                        pending.clone()
                    }));
                    let _ = handle.emit("queue-updated", count);
                    #[cfg(windows)]
                    handle
                        .state::<approval_notify::ApprovalNotifier>()
                        .update(ids);
                }
            });
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    hub.lock().unwrap().pool.prune();
                    transfers
                        .lock()
                        .unwrap()
                        .retain(|_, idle| idle.last_used.elapsed() < Duration::from_secs(120));
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())?
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                show(app)
            }
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<mcp::Hub>().lock().unwrap().invalidate();
                let sessions = std::mem::take(&mut *app.state::<Sessions>().lock().unwrap());
                drop(sessions);
                app.state::<Transfers>().lock().unwrap().clear();
                let _ = app.state::<mcp::Hub>().lock().unwrap().db.checkpoint(true);
            }
        });
    Ok(())
}
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() >= 2 && args[0] == "--ota-relaunch-helper" {
        if let Err(err) = updates::run_ota_relaunch_helper(std::path::Path::new(&args[1])) {
            eprintln!("TernTTY relaunch helper: {err:#}");
            std::process::exit(1);
        }
        return;
    }
    if ssh::askpass() {
        return;
    }
    if args.first().map(String::as_str) == Some("mcp") {
        if let Err(err) = mcp::bridge() {
            eprintln!("{err:#}");
            std::process::exit(1)
        }
        return;
    }
    if let Err(error) = run() {
        #[cfg(unix)]
        eprintln!("TernTTY: {error:#}");
        #[cfg(windows)]
        {
            use windows_sys::Win32::UI::WindowsAndMessaging::*;
            let text: Vec<u16> = format!("TernTTY 启动失败\n{error:#}\n若缺少 WebView2，请安装或修复 Microsoft Edge WebView2 Evergreen Runtime。\nhttps://developer.microsoft.com/microsoft-edge/webview2/")
                .encode_utf16()
                .chain([0])
                .collect();
            unsafe {
                MessageBoxW(
                    std::ptr::null_mut(),
                    text.as_ptr(),
                    std::ptr::null(),
                    MB_ICONERROR,
                );
            }
        }
    }
}
#[tauri::command]
fn startup(app: tauri::AppHandle, enabled: Option<bool>) -> IpcResult<bool> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if let Some(enable) = enabled {
        if enable {
            manager.enable()
        } else {
            manager.disable()
        }
        .map_err(|e| e.to_string())?;
    }
    manager.is_enabled().map_err(|e| e.to_string())
}

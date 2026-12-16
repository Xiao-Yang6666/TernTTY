#![cfg_attr(windows, windows_subsystem = "windows")]
mod appearance;
mod backup;
mod docker;
mod docker_logs;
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
        "save" => data["device"]["id"].as_str(),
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
fn manage(hub: &Hub, op: &str, data: Value) -> Result<Value> {
    let mut app = hub.lock().unwrap();
    let id = data["id"].as_str().unwrap_or_default();
    match op {
        "welcome_done" => {
            app.db.put("welcome", "0")?;
            Ok(Value::Null)
        }
        "mcp_start" => {
            app.db
                .put("mcp_start", if data["enabled"] == true { "1" } else { "0" })?;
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
                &format!("{:?} / {:?}", dev.access, dev.mode),
            )?;
            Ok(json!(dev))
        }
        "delete" => {
            app.db.db.execute("DELETE FROM devices WHERE id=?", [id])?;
            app.invalidate();
            Ok(Value::Null)
        }
        "aliases" => Ok(json!(app.db.aliases()?)),
        "import" => Ok(json!(app.db.import(
            serde_json::from_value(data["aliases"].clone())?,
            data["group"].as_str().unwrap_or_default()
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
            Ok(json!(policy::decide(&dev, &action)))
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

#[tauri::command]
async fn open_session(
    app: tauri::AppHandle,
    hub: State<'_, Hub>,
    sessions: State<'_, Sessions>,
    device: String,
    cols: u16,
    rows: u16,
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
    let session = terminal::start(target, wsl, &prompt, cols, rows, output, move || {
        let old = state.lock().unwrap().remove(&key);
        drop(old);
        plugin_windows::disconnected(&app, &key);
        let _ = app.emit("session-end", key);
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
    ticket: String,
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
    hub: State<'_, Hub>,
    transfers: State<'_, Transfers>,
    listings: State<'_, Listings>,
    request: FileRequest,
    progress: Channel<Value>,
) -> IpcResult<Value> {
    let ticket = request.ticket.clone();
    let listing = request.op == "list";
    let task = async {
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
        let last = Mutex::new(Instant::now());
        let update = |bytes: u64| {
            let mut timestamp = last.lock().unwrap();
            if timestamp.elapsed() > Duration::from_millis(150) {
                let _ = progress.send(json!(bytes));
                *timestamp = Instant::now();
            }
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
            "read" | "download" => {
                let mut data = client
                    .read(&path, local.as_deref(), sftp::TEXT_LIMIT, update)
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
                        op == "write",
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
    if !listing {
        return task.await.map_err(err);
    }
    let (cancel, cancelled) = tokio::sync::oneshot::channel();
    listings.lock().unwrap().insert(ticket.clone(), cancel);
    let result = tokio::select! {
        _=cancelled => Err("已取消读取".to_string()),
        result=tokio::time::timeout(Duration::from_secs(60),task)=>result.context("目录读取超时，请重试").and_then(|v|v).map_err(err),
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

fn app_commands() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        plugin_windows::open_plugin_window,
        plugin_windows::plugin_context,
        control,
        startup,
        backup::backup_unlock,
        backup::backup_lock,
        backup::backup_action,
        appearance::window_style,
        appearance::import_pack,
        appearance::export_palette,
        plugins::plugin_info,
        plugins::plugin_manage,
        plugins::plugin_catalog,
        updates::check_update,
        updates::download_update,
        updates::install_update,
        updates::releases_page,
        plugins::run_plugin,
        plugin_badge,
        open_session,
        monitor,
        tunnel,
        input,
        resize,
        close_session,
        cancel_listing,
        files
    ]
}

fn with_window_handlers(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .on_window_event(|win, event| {
            if win.label() != "main" {
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    win.state::<plugin_windows::Windows>().forget(win.label());
                }
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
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

fn run() -> Result<()> {
    let Some(_instance) = single_instance()? else {
        return Ok(());
    };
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
        .manage(hub.clone())
        .manage(Sessions::default())
        .manage(plugins::Jobs::default())
        .manage(updates::Pending::default())
        .manage(plugin_windows::Windows::default())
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
            let quit = MenuItem::with_id(app, "quit", "退出并断开连接", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("TernTTY")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show(app),
                    "quit" => app.exit(0),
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
            tauri::async_runtime::spawn(mcp::serve(hub.clone()));
            let normal = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            let pending = tauri::image::Image::from_bytes(include_bytes!("../icons/pending.png"))?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut previous = (0, 0);
                loop {
                    tokio::time::sleep(Duration::from_millis(700)).await;
                    #[cfg(unix)]
                    if let Some(dir) = dirs::data_local_dir() {
                        if std::fs::remove_file(dir.join("SSH-AS/show.request")).is_ok() {
                            show(&handle)
                        }
                    }
                    let count = hub.lock().unwrap().pending.len();
                    let alerts = PLUGIN_ALERTS.load(std::sync::atomic::Ordering::Relaxed);
                    if (count, alerts) == previous {
                        continue;
                    }
                    previous = (count, alerts);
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
                }
            });
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(30)).await;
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
                let sessions = std::mem::take(&mut *app.state::<Sessions>().lock().unwrap());
                drop(sessions);
                app.state::<Transfers>().lock().unwrap().clear();
            }
        });
    Ok(())
}
fn main() {
    if ssh::askpass() {
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("mcp") {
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
            let text: Vec<u16> = format!("TernTTY 启动失败\n{error:#}")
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

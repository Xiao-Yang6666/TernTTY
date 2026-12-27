//! Independent, host-rendered plugin windows. No plugin HTML, scripts or URLs.
use crate::{Hub, IpcResult, Sessions, err, plugins};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[derive(Clone)]
struct Binding {
    plugin: String,
    revision: String,
    session: Option<String>,
    scope: String,
}
impl Binding {
    fn label(&self) -> String {
        format!(
            "plugin-{}-{}-{}",
            self.plugin.replace('.', "_"),
            self.revision,
            self.scope
        )
    }
}
#[derive(Default)]
pub struct Windows {
    windows: Mutex<HashMap<String, Binding>>,
    opening: tokio::sync::Mutex<()>,
}
impl Windows {
    pub fn forget(&self, label: &str) {
        self.windows.lock().unwrap().remove(label);
    }
    fn lookup(&self, label: &str) -> Result<Binding> {
        self.windows
            .lock()
            .unwrap()
            .get(label)
            .cloned()
            .context("插件窗口已关闭")
    }
    pub fn check(&self, label: &str, plugin: &str, revision: &str, id: Option<&str>) -> Result<()> {
        let b = self.lookup(label)?;
        ensure!(
            b.plugin == plugin && b.revision == revision && b.session.as_deref() == id,
            "插件或目标与窗口授权不符"
        );
        Ok(())
    }
}
pub fn allowed(label: &str, cmd: &str) -> bool {
    label == "main"
        || (label.starts_with("plugin-")
            && matches!(cmd, "run_plugin" | "plugin_context" | "window_style"))
}
fn invalidate(app: &AppHandle, matches: impl Fn(&Binding) -> bool) {
    let state = app.state::<Windows>();
    let labels = {
        let mut windows = state.windows.lock().unwrap();
        let labels = windows
            .iter()
            .filter(|(_, b)| matches(b))
            .map(|(l, _)| l.clone())
            .collect::<Vec<_>>();
        for l in &labels {
            windows.remove(l);
        }
        labels
    };
    for l in labels {
        if let Some(w) = app.get_webview_window(&l) {
            let _ = w.destroy();
        }
    }
}
pub fn disconnected(app: &AppHandle, id: &str) {
    invalidate(app, |b| b.session.as_deref() == Some(id))
}
pub fn plugin_changed(app: &AppHandle, id: &str) {
    invalidate(app, |b| b.plugin == id)
}
pub fn device_changed(app: &AppHandle, id: &str) {
    invalidate(app, |b| b.scope == id)
}

fn context(app: &AppHandle, plugin: &str, revision: &str, id: Option<&str>) -> Result<Value> {
    let sessions = app.state::<Sessions>();
    let (target, total) = {
        let sessions = sessions.lock().unwrap();
        let target = if let Some(id) = id {
            Some(
                sessions
                    .get(id)
                    .and_then(|s| s.workspace.target.as_ref())
                    .context("SSH 会话已断开")?
                    .0
                    .clone(),
            )
        } else {
            None
        };
        (target, sessions.len())
    };
    let hub = app.state::<Hub>();
    let db = &hub.lock().unwrap().db;
    let info = plugins::window_info(db, plugin, revision, target.as_ref())?;
    let (name, access, ui_access) = match target {
        Some(d) => {
            let current = db.device(&d.id)?.0;
            (current.name, Some(current.access), Some(current.ui_access))
        }
        None if info["scope"] == "local" => ("本机".into(), None, None),
        None => ("当前窗口".into(), None, None),
    };
    let prefs: Value = db
        .get("prefs")?
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    let theme = |key: &str| {
        prefs["packs"]
            .as_array()
            .and_then(|list| {
                list.iter()
                    .find(|p| p["kind"] == "theme" && p["id"] == prefs[key])
            })
            .unwrap_or(&prefs[key])
    };
    Ok(json!({
       "tool":info,"id":id,"name":name,"access":access,
       "uiAccess":ui_access,"total":total,
       "theme":theme("theme"),"followSystem":prefs["followSystem"]==true,
       "lightTheme":theme("lightTheme"),"darkTheme":theme("darkTheme")
    }))
}
#[tauri::command]
pub async fn plugin_context(
    window: WebviewWindow,
    app: AppHandle,
    state: State<'_, Windows>,
) -> IpcResult<Value> {
    let b = state.lookup(window.label()).map_err(err)?;
    context(&app, &b.plugin, &b.revision, b.session.as_deref()).map_err(err)
}
#[tauri::command]
pub async fn open_plugin_window(
    app: AppHandle,
    state: State<'_, Windows>,
    plugin: String,
    revision: String,
    id: Option<String>,
) -> IpcResult<()> {
    let _guard = state.opening.lock().await;
    let ctx = context(&app, &plugin, &revision, id.as_deref()).map_err(err)?;
    let binding = Binding {
        plugin,
        revision,
        session: id,
        scope: ctx["tool"]["scope"].as_str().unwrap().into(),
    };
    let label = binding.label();
    if let Some(w) = app.get_webview_window(&label) {
        if cfg!(test) {
            return Ok(());
        }
        w.unminimize()
            .and_then(|_| w.show())
            .and_then(|_| w.set_focus())
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    let wide = ctx["tool"]["capability"] == "docker.containers";
    let title = format!(
        "{} · {} — TernTTY",
        ctx["tool"]["name"].as_str().unwrap(),
        ctx["name"].as_str().unwrap()
    );
    state.windows.lock().unwrap().insert(label.clone(), binding);
    let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("plugin.html".into()))
        .visible(!cfg!(test))
        .focused(!cfg!(test))
        .title(title)
        .inner_size(if wide { 990. } else { 510. }, 650.)
        .min_inner_size(if wide { 690. } else { 360. }, 390.)
        .disable_drag_drop_handler()
        .center()
        .build();
    match win {
        Ok(w) if state.lookup(&label).is_err() => {
            let _ = w.destroy();
            Err("授权已变更，请重新打开".into())
        }
        Ok(_) => Ok(()),
        Err(e) => {
            state.forget(&label);
            Err(e.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    #[ignore = "Requires Windows WebView2 and a built frontend"]
    fn native_plugin_window() -> Result<()> {
        use crate::{Backend, Store};
        use std::{sync::Arc, time::Duration};
        async fn exercise(app: &AppHandle) -> Result<()> {
            let main = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse()?),
            )
            .visible(false)
            .build()?;
            #[cfg(windows)]
            {
                ensure!(
                    crate::appearance::frame(main.clone(), "init".into())
                        .await
                        .map_err(anyhow::Error::msg)?
                );
                ensure!(!main.is_decorated()?, "window frame did not initialize");
            }
            let change = serde_json::from_value(json!({"op":"install","id":"sample.overview",
                "scopes":["window"],"text":include_str!("../extensions/overview.tern")}))?;
            let hub = app.state::<Hub>();
            let tools = plugins::plugin_manage(app.clone(), hub.clone(), change)
                .await
                .map_err(anyhow::Error::msg)?;
            let revision = tools[0]["revision"].as_str().context("missing revision")?;
            let open = || {
                open_plugin_window(
                    app.clone(),
                    app.state::<Windows>(),
                    "sample.overview".into(),
                    revision.into(),
                    None,
                )
            };
            for n in 1..=2 {
                open().await.map_err(anyhow::Error::msg)?;
                open().await.map_err(anyhow::Error::msg)?;
                let windows = app.webview_windows();
                ensure!(
                    windows.len() == 2 && main.is_enabled()?,
                    "main blocked or duplicate window"
                );
                let child = windows
                    .values()
                    .find(|w| w.label() != "main")
                    .context("no plugin window")?;
                // The real plugin.js requests context and runs the signed overview module on load.
                loop {
                    let history = hub.lock().unwrap().db.history()?;
                    if history
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|row| row["action"] == "插件执行" && row["result"] == "完成")
                        .count()
                        == n
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                if n == 1 {
                    child.close()?;
                } else {
                    plugin_changed(app, "sample.overview");
                }
                while app.get_webview_window(child.label()).is_some()
                    || app.state::<Windows>().lookup(child.label()).is_ok()
                {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                ensure!(main.is_enabled()?);
            }
            Ok(())
        }
        let dir = tempfile::tempdir()?;
        let hub: Hub = Arc::new(Mutex::new(Backend::new(Store::open(
            &dir.path().join("test.sqlite"),
        )?)?));
        let mut ctx = tauri::generate_context!();
        ctx.config_mut().app.windows.clear();
        ctx.config_mut().identifier = "app.terntty.window-test".into();
        let (tx, rx) = std::sync::mpsc::channel();
        crate::with_window_handlers(tauri::Builder::default().any_thread())
            .manage(hub)
            .manage(Sessions::default())
            .manage(plugins::Jobs::default())
            .manage(Windows::default())
            .setup(move |app| {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let outcome =
                        tokio::time::timeout(Duration::from_secs(25), exercise(&handle)).await;
                    let _ = tx.send(outcome);
                    handle.exit(0);
                });
                Ok(())
            })
            .build(ctx)?
            .run_return(|_, _| {});
        rx.recv()??
    }

    #[test]
    fn child_access_is_bound_to_tool_revision_and_session() {
        let state = Windows::default();
        let binding = Binding {
            plugin: "tern.docker".into(),
            revision: "one".into(),
            session: Some("a".into()),
            scope: "dev".into(),
        };
        let label = binding.label();
        assert!(allowed(&label, "plugin_context") && allowed(&label, "run_plugin"));
        for cmd in [
            "control",
            "files",
            "resource_terminal",
            "local_files",
            "stage_drop",
            "follow_logs",
            "stop_follow",
            "frame",
            "input",
            "open_session",
            "open_plugin_window",
            "plugin_manage",
            "backup_unlock",
            "export_logs",
            "terminal_view",
            "open_http",
            "work_pending",
            "quit_confirmed",
        ] {
            assert!(!allowed(&label, cmd));
            assert!(!allowed("terminal-123", cmd));
            assert!(allowed("main", cmd));
        }
        state.windows.lock().unwrap().insert(label.clone(), binding);
        assert!(state.check(&label, "tern.docker", "one", Some("a")).is_ok());
        assert!(
            state
                .check(&label, "tern.docker", "one", Some("b"))
                .is_err()
        );
        assert!(
            state
                .check(&label, "tern.docker", "two", Some("a"))
                .is_err()
        );
        assert!(state.check(&label, "other.tool", "one", Some("a")).is_err());
        state.forget(&label);
        assert!(
            state
                .check(&label, "tern.docker", "one", Some("a"))
                .is_err()
        );
    }
}

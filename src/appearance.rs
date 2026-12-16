use anyhow::{Result, ensure};
use serde_json::Value;
use std::io::Read;
use tauri::{AppHandle, Theme, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const MAX_PACKAGE: usize = 32 * 1024;

#[tauri::command]
pub fn window_style(window: WebviewWindow, light: Option<bool>) -> Result<(), String> {
    window
        .set_theme(light.map(|light| if light { Theme::Light } else { Theme::Dark }))
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn frame(window: WebviewWindow, action: String) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("仅限主窗口".into());
    }
    let result = match action.as_str() {
        "show" => window
            .show()
            .and_then(|_| window.unminimize())
            .and_then(|_| window.set_focus()),
        "init" => {
            #[cfg(any(windows, target_os = "macos"))]
            {
                use tauri::window::{Color, Effect, EffectsBuilder};
                #[cfg(windows)]
                let (native, effect) = (window.set_decorations(false), Effect::Mica);
                #[cfg(target_os = "macos")]
                let (native, effect) = (
                    window.set_title_bar_style(tauri::TitleBarStyle::Overlay),
                    Effect::UnderWindowBackground,
                );
                native.map_err(|e| e.to_string())?;
                if window
                    .set_effects(EffectsBuilder::new().effect(effect).build())
                    .is_ok()
                {
                    let _ = window.set_background_color(Some(Color(0, 0, 0, 0)));
                }
                return Ok(true);
            }
            #[cfg(not(any(windows, target_os = "macos")))]
            return Ok(false);
        }
        "drag" => window.start_dragging(),
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "minimize" => window.minimize(),
        "close" => window.close(),
        _ => return Err("未知窗口操作".into()),
    };
    result.map(|_| true).map_err(|e| e.to_string())
}

// Native dialogs keep both the input and export paths under user control.
#[tauri::command]
pub async fn import_pack(app: AppHandle) -> Result<Option<String>, String> {
    let result = (|| -> Result<Option<String>> {
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("TernTTY", &["tern", "json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = selected.into_path()?;
        ensure!(path.is_file(), "请选择插件包或 JSON 文件");
        let mut text = String::new();
        std::fs::File::open(path)?
            .take((crate::plugins::MAX_BYTES + 1) as u64)
            .read_to_string(&mut text)?;
        ensure!(
            text.len() <= crate::plugins::MAX_BYTES,
            "插件包超过大小限制"
        );
        Ok(Some(text))
    })();
    result.map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn export_logs(app: AppHandle, content: String) -> Result<bool, String> {
    let result = (|| -> Result<bool> {
        ensure!(content.len() <= 16 * 1024 * 1024, "请缩小筛选范围");
        let Some(dest) = app
            .dialog()
            .file()
            .add_filter("Text", &["log", "txt"])
            .set_file_name("docker.log")
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = dest.into_path()?;
        ensure!(
            matches!(
                path.extension().and_then(|x| x.to_str()),
                Some("log" | "txt")
            ),
            "请选择 .log 或 .txt 文件"
        );
        std::fs::write(path, content)?;
        Ok(true)
    })();
    result.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn export_palette(app: AppHandle, data: Value) -> Result<bool, String> {
    let result = (|| -> Result<bool> {
        ensure!(
            data["kind"] == "theme" && data["api"] == 1,
            "只支持配色导出"
        );
        let bytes = serde_json::to_vec_pretty(&data)?;
        ensure!(bytes.len() <= MAX_PACKAGE, "扩展过大");
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("TernTTY JSON", &["json"])
            .set_file_name("theme.terntty.json")
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = selected.into_path()?;
        ensure!(
            path.extension()
                .and_then(|v| v.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("json")),
            "请选择 .json 文件"
        );
        std::fs::write(path, bytes)?;
        Ok(true)
    })();
    result.map_err(|e| e.to_string())
}

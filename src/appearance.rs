use anyhow::{Result, ensure};
use serde_json::Value;
use std::io::Read;
use tauri::{AppHandle, Theme, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const MAX_PACKAGE: usize = 32 * 1024;

#[tauri::command]
pub fn window_style(window: WebviewWindow, light: bool) -> Result<(), String> {
    window
        .set_theme(Some(if light { Theme::Light } else { Theme::Dark }))
        .map_err(|err| err.to_string())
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

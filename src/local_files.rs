//! Desktop-only metadata for the local side of the file browser.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::Path, time::UNIX_EPOCH};

pub(crate) fn list(path: &Path) -> Result<Value> {
    ensure!(path.is_absolute(), "请输入本机绝对路径");
    #[cfg(windows)]
    ensure!(
        matches!(path.components().next(), Some(std::path::Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_))),
        "请选择本机磁盘目录"
    );
    let mut entries = Vec::new();
    let mut skipped = 0;
    for item in fs::read_dir(path).context("无法打开本机目录")? {
        let Ok(item) = item else {
            skipped += 1;
            continue;
        };
        let (Ok(name), Ok(meta)) = (item.file_name().into_string(), item.metadata()) else {
            skipped += 1;
            continue;
        };
        if !(meta.is_file() || meta.is_dir()) {
            skipped += 1;
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
            {
                skipped += 1;
                continue;
            }
        }
        let time = meta
            .modified()
            .ok()
            .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |v| v.as_secs());
        entries.push(json!({"name":name,"dir":meta.is_dir(),"size":meta.len(),"time":time,"path":item.path()}));
        ensure!(
            entries.len() <= 20_000,
            "本机目录超过 20000 项，请选择子目录"
        );
    }
    Ok(
        json!({"path":path,"parent":path.parent(),"entries":entries,"skipped":skipped,"separator":std::path::MAIN_SEPARATOR}),
    )
}

#[tauri::command]
pub async fn local_files(
    window: tauri::WebviewWindow,
    path: Option<String>,
) -> crate::IpcResult<Value> {
    if window.label() != "main" {
        return Err("仅主窗口可浏览本机目录".into());
    }
    tokio::task::spawn_blocking(move || {
        let dir = path
            .map(Into::into)
            .or_else(|| dirs::download_dir().filter(|p| p.is_dir()))
            .or_else(dirs::home_dir)
            .context("请先选择本机目录")?;
        list(&dir)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(crate::err)
}

// One staged browser drop at a time. The temporary file is owned by the upload.
#[derive(Default)]
pub struct DropFile(pub std::sync::Mutex<Option<(String, tempfile::NamedTempFile)>>);
#[tauri::command]
pub fn stage_drop(
    window: tauri::WebviewWindow,
    state: tauri::State<DropFile>,
    request: tauri::ipc::Request<'_>,
) -> crate::IpcResult<()> {
    use std::io::Write;
    let run = || -> Result<()> {
        ensure!(window.label() == "main", "仅主窗口可上传");
        let ticket = request
            .headers()
            .get("x-ticket")
            .context("缺少任务编号")?
            .to_str()?;
        let mut slot = state.0.lock().unwrap();
        if ticket == "cancel" {
            *slot = None;
            return Ok(());
        }
        uuid::Uuid::parse_str(ticket)?;
        let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
            anyhow::bail!("文件数据无效")
        };
        ensure!(bytes.len() <= 1024 * 1024, "数据块过大");
        if request.headers().contains_key("x-start") {
            *slot = Some((ticket.to_owned(), tempfile::NamedTempFile::new()?));
        }
        let (id, file) = slot.as_mut().context("拖放已取消")?;
        ensure!(id == ticket, "上传任务已改变");
        file.write_all(bytes)?;
        Ok(())
    };
    run().map_err(crate::err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_metadata_only() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        fs::write(tmp.path().join("中文.txt"), "content")?;
        fs::create_dir(tmp.path().join("folder"))?;
        #[cfg(unix)]
        std::os::unix::fs::symlink("中文.txt", tmp.path().join("link"))?;
        let data = list(tmp.path())?;
        let rows = data["entries"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(
            rows.iter()
                .any(|e| e["name"] == "中文.txt" && e["size"] == 7)
        );
        assert!(rows.iter().any(|e| e["dir"] == true));
        assert!(!data.to_string().contains("content"));
        assert!(list(Path::new(".")).is_err());
        Ok(())
    }
}

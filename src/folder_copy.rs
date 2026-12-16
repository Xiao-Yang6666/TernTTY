//! Desktop-only tree copy. Never merge directories or traverse links.
use crate::{
    local_files,
    sftp::{self, Sftp},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn child(parent: &Path, name: &str) -> Result<PathBuf> {
    ensure!(
        !name.is_empty()
            && !matches!(name, "." | "..")
            && !name.contains(['/', '\\'])
            && !name.chars().any(char::is_control),
        "无效文件名"
    );
    #[cfg(windows)]
    {
        let base = name
            .split('.')
            .next()
            .unwrap()
            .trim_end()
            .to_ascii_uppercase();
        ensure!(
            !name.contains([':', '<', '>', '"', '|', '?', '*'])
                && !name.ends_with(['.', ' '])
                && !matches!(
                    base.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                && !base
                    .strip_prefix("COM")
                    .or_else(|| base.strip_prefix("LPT"))
                    .is_some_and(|s| s.chars().count() == 1 && s.chars().all(|x| x.is_numeric())),
            "文件名不适用于 Windows"
        );
    }
    Ok(parent.join(name))
}
pub async fn transfer(
    client: &mut Sftp,
    remote: &str,
    local: &str,
    upload: bool,
    progress: impl Fn(u64) -> Result<()>,
) -> Result<Value> {
    ensure!(
        remote.starts_with('/')
            && remote
                .split('/')
                .skip(1)
                .all(|n| !matches!(n, "" | "." | "..")),
        "请选择有效子目录"
    );
    let mut pending = vec![(remote.to_owned(), PathBuf::from(local), 0usize)];
    let (mut bytes, mut count, mut skipped) = (0u64, 0usize, 0u64);
    while let Some((path, dir, depth)) = pending.pop() {
        progress(bytes)?;
        ensure!(depth < 48, "目录嵌套过深");
        let data = if upload {
            ensure!(std::fs::symlink_metadata(&dir)?.is_dir(), "本机目录已变更");
            let src = dir.clone();
            let listing = tokio::task::spawn_blocking(move || local_files::list(&src)).await??;
            client
                .change("mkdir", &path, "")
                .await
                .context("不能创建远端目录，请检查是否同名")?;
            listing
        } else {
            client.check_components(&path, sftp::DIR).await?;
            let listing = client.list(&path).await?;
            ensure!(listing["path"] == path, "远程路径已变化");
            tokio::fs::create_dir(&dir)
                .await
                .context("不能创建本机目录，请检查是否同名")?;
            listing
        };
        skipped += data["skipped"].as_u64().unwrap_or(0);
        for e in data["entries"].as_array().context("无法读取目录内容")? {
            progress(bytes)?;
            count += 1;
            ensure!(count <= 50_000, "单次最多传输 50000 项");
            if e["link"] == true || (!upload && e["dir"] != true && e["regular"] != true) {
                skipped += 1;
                continue;
            }
            let name = e["name"].as_str().context("名称无效")?;
            let file = child(&dir, name)?;
            let target = format!("{path}/{name}");
            if e["dir"] == true {
                pending.push((target, file, depth + 1));
                continue;
            }
            let filename = file.to_str().context("路径不是 UTF-8")?;
            let update = |n| progress(bytes + n);
            let result = if upload {
                ensure!(
                    std::fs::symlink_metadata(&file)?.is_file(),
                    "本机文件已变更"
                );
                client
                    .write(&target, Some(filename), "", false, None, update)
                    .await?
            } else {
                client.check_components(&target, sftp::FILE).await?;
                client.read(&target, Some(filename), 0, update).await?
            };
            bytes += result["size"].as_u64().context("传输计数异常")?;
        }
    }
    Ok(json!({"size":bytes,"skipped":skipped}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn single_component_only() {
        let root = Path::new("folder");
        for x in ["", ".", "..", "../etc", "a/b", r"..\test"] {
            assert!(child(root, x).is_err())
        }
        assert!(child(root, "中文 文件.md").is_ok());
    }
}

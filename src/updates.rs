use crate::{IpcResult, err};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{Client, redirect::Policy};
use ring::{
    digest::{SHA256, digest},
    signature::{ED25519, UnparsedPublicKey},
};
use semver::Version;
use serde_json::{Value, json};
use std::{io::Write, sync::Mutex, time::Duration};

const ROOT: &str = "https://github.com/Xiao-Yang6666/TernTTY/releases";
const CURRENT: &str = env!("CARGO_PKG_VERSION");
const MAX: usize = 256 * 1024 * 1024;
const PREFIX: &str = "TernTTY desktop update v1\n";
struct Download {
    version: String,
    hash: String,
    file: tempfile::TempPath,
    dir: tempfile::TempDir,
}
#[derive(Default)]
pub struct Pending(Mutex<Option<Download>>);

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
    progress: Option<&tauri::ipc::Channel<u64>>,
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
    ensure!(
        res.status() == 200 && res.content_length().unwrap_or(0) <= max as u64,
        "无法获取更新文件"
    );
    let mut buf = Vec::new();
    let mut sent = 0;
    while let Some(chunk) = res.chunk().await? {
        ensure!(buf.len() + chunk.len() <= max, "更新文件过大");
        buf.extend_from_slice(&chunk);
        if let Some(channel) = progress
            && buf.len() - sent >= 524288
        {
            sent = buf.len();
            channel
                .send(sent as u64)
                .map_err(|_| anyhow::anyhow!("下载已取消"))?;
        }
    }
    Ok(buf)
}
fn platform() -> Result<(&'static str, bool)> {
    let dir = std::env::current_exe()?
        .parent()
        .context("未找到程序目录")?
        .to_owned();
    Ok(match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64")
            if dir.join("Uninstall.exe").is_file() && !dir.join("portable-data").exists() =>
        {
            ("Windows-x64-Setup.exe", true)
        }
        ("windows", "x86_64") => ("Windows-x64-Portable.zip", false),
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
#[tauri::command]
pub async fn check_update() -> IpcResult<Value> {
    latest().await.map_err(err)
}
async fn latest() -> Result<Value> {
    // The public release redirect also works when GitHub's shared API quota is exhausted.
    if let Ok(tag) = latest_tag().await {
        if stable(&tag)? <= stable(CURRENT)? {
            return Ok(Value::Null);
        }
        let mut update = json!({"version":tag,"signed":false,"install":false});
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
                        .take(600)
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
        "version":v,
        "signed":signed,
        "install":target.is_some_and(|(_,install)|install),
        "notes":release["body"].as_str().unwrap_or("").chars().take(600).collect::<String>()
    }))
}
#[tauri::command]
pub fn releases_page() -> IpcResult<()> {
    webbrowser::open(&format!("{ROOT}/latest")).map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn download_update(
    version: String,
    progress: tauri::ipc::Channel<u64>,
    pending: tauri::State<'_, Pending>,
) -> IpcResult<String> {
    async {
        ensure!(stable(&version)? > stable(CURRENT)?, "版本已过期");
        let (suffix, install) = platform()?;
        let name = format!("TernTTY-{version}-{suffix}");
        let root = format!("{ROOT}/download/v{version}");
        let http = client()?;
        let doc = fetch(&http, format!("{root}/update.json"), 32768, None).await?;
        let key = STANDARD.decode(include_str!("release.pub").trim())?;
        let hash = verify_manifest(&doc, &key, &version, &name)?;
        let bytes = fetch(&http, format!("{root}/{name}"), MAX, Some(&progress)).await?;
        check_hash(&bytes, &hash)?;
        let dir = dirs::download_dir().context("未找到下载目录")?;
        let stage = if install {
            Some(tempfile::Builder::new().prefix("TernTTY-").tempdir()?)
        } else {
            None
        };
        let mut file = tempfile::Builder::new()
            .prefix("TernTTY-")
            .suffix(if install { ".exe" } else { ".tmp" })
            .tempfile_in(stage.as_ref().map_or(dir.as_path(), |d| d.path()))?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        if install {
            *pending.0.lock().unwrap() = Some(Download {
                version,
                hash,
                file: file.into_temp_path(),
                dir: stage.context("临时目录不可用")?,
            });
            return Ok(String::new());
        }
        let path = dir.join(name);
        file.persist_noclobber(&path)
            .context("无法保存，请检查是否已有同名文件")?;
        Ok(path.display().to_string())
    }
    .await
    .map_err(err)
}
#[tauri::command]
pub async fn install_update(version: String, pending: tauri::State<'_, Pending>) -> IpcResult<()> {
    (|| {
        ensure!(platform()?.1, "请手动安装");
        let mut lock = pending.0.lock().unwrap();
        let item = lock.as_ref().context("请重新下载")?;
        ensure!(item.version == version, "请重新确认版本");
        let mut file = std::fs::File::options();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            file.share_mode(1);
        }
        let input = file.read(true).open(&item.file)?;
        ensure!(input.metadata()?.len() <= MAX as u64, "安装包大小异常");
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut &input, &mut bytes)?;
        check_hash(&bytes, &item.hash)?;
        std::process::Command::new(&item.file)
            .args(["/S", "/UPDATE"])
            .spawn()?;
        drop(input);
        let item = lock.take().unwrap();
        let _ = item.file.keep();
        let _ = item.dir.keep();
        Ok(())
    })()
    .map_err(err)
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
}

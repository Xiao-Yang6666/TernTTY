use crate::uid;
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{
    Method, Url,
    blocking::{Client, RequestBuilder, Response},
    redirect::Policy,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{io::Read, time::Duration};
use tern_backup::MAX_ARCHIVE;

#[derive(Default, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Target {
    pub provider: String,
    pub endpoint: String,
    pub user: String,
    pub token: String,
    pub client: String,
    pub client_secret: String,
    pub refresh: String,
}
pub fn client() -> Result<Client> {
    Ok(Client::builder()
        .user_agent("TernTTY/0.6")
        .https_only(true)
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(90))
        .build()?)
}
fn send(req: RequestBuilder) -> Result<Response> {
    req.send()
        .map_err(|_| anyhow::anyhow!("连接失败，请检查网络、证书及服务地址"))
}
fn checked(req: RequestBuilder) -> Result<Response> {
    let res = send(req)?;
    ensure!(
        res.status().is_success(),
        "服务拒绝了请求（HTTP {}），请检查权限、地址和凭据",
        res.status()
    );
    Ok(res)
}
pub fn bounded(r: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut b = vec![];
    r.take(limit as u64 + 1).read_to_end(&mut b)?;
    ensure!(b.len() <= limit, "文件或目录响应过大");
    Ok(b)
}
pub fn parse(req: RequestBuilder) -> Result<Value> {
    Ok(serde_json::from_slice(&bounded(
        checked(req)?,
        MAX_ARCHIVE * 2,
    )?)?)
}
fn file(s: &str) -> bool {
    s.starts_with("tern-")
        && s.ends_with(".ternbak")
        && s.len() < 160
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}
fn id(s: &str) -> Result<&str> {
    ensure!(
        !s.is_empty()
            && s.len() < 512
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"!_-".contains(&b)),
        "无效文件编号"
    );
    Ok(s)
}
fn dav_list(xml: &[u8]) -> Result<Vec<String>> {
    use quick_xml::{Reader, events::Event};
    let mut reader = Reader::from_reader(xml);
    let mut out = vec![];
    loop {
        match reader.read_event()? {
            Event::Start(e) if e.local_name().as_ref() == b"href" => {
                let value = reader.read_text(e.name())?;
                let name = value.rsplit('/').next().unwrap_or("");
                if file(name) {
                    out.push(name.to_string())
                }
            }
            Event::Eof => break,
            _ => (),
        }
    }
    Ok(out)
}
fn visibility(data: &Value, repo: &str) -> Result<bool> {
    ensure!(
        data["full_name"]
            .as_str()
            .is_some_and(|v| v.eq_ignore_ascii_case(repo)),
        "仓库身份无法验证"
    );
    data["private"]
        .as_bool()
        .context("无法确认仓库是否私有，已取消上传")
}
const GRAPH: &str = "https://graph.microsoft.com/v1.0/me/drive";
const DRIVE: &str = "https://www.googleapis.com/drive/v3/files";
impl Target {
    pub fn oauth(&self) -> bool {
        matches!(self.provider.as_str(), "google" | "microsoft")
    }
    fn repo(&self) -> Result<String> {
        let parts = self.endpoint.split('/').collect::<Vec<_>>();
        ensure!(
            parts.len() == 2
                && parts.iter().all(|v| !v.is_empty()
                    && v.len() <= 100
                    && !v.starts_with('.')
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))),
            "请填写 owner/repo"
        );
        Ok(format!(
            "{}/repos/{}",
            if self.provider == "github" {
                "https://api.github.com"
            } else {
                "https://gitee.com/api/v5"
            },
            self.endpoint
        ))
    }
    fn dav(&self, name: &str) -> Result<Url> {
        let url = Url::parse(&self.endpoint).context("请指定已有的 WebDAV 目录")?;
        ensure!(
            url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "请输入无凭据和参数的 HTTPS 目录地址"
        );
        Ok(Url::parse(&format!(
            "{}/{name}",
            url.as_str().trim_end_matches('/')
        ))?)
    }
    pub fn private(&self) -> Result<bool> {
        match self.provider.as_str() {
            "github" | "gitee" => {
                ensure!(!self.token.is_empty(), "请填写仓库令牌");
                visibility(
                    &parse(client()?.get(self.repo()?).bearer_auth(&self.token))?,
                    &self.endpoint,
                )
            }
            "webdav" => {
                self.dav("")?;
                Ok(true)
            }
            "microsoft" | "google" => {
                ensure!(!self.token.is_empty(), "请先登录云盘");
                Ok(true)
            }
            "local" => Ok(true),
            _ => bail!("未选择备份位置"),
        }
    }
    fn app(&self, c: &Client) -> Result<String> {
        let v = parse(
            c.get(format!("{GRAPH}/special/approot"))
                .bearer_auth(&self.token),
        )?;
        Ok(format!(
            "{GRAPH}/items/{}",
            id(v["id"].as_str().context("无法打开应用文件夹")?)?
        ))
    }
    pub fn upload(&self, name: &str, bytes: Vec<u8>, public: bool) -> Result<()> {
        ensure!(
            file(name) && bytes.starts_with(b"TERNBAK\x01"),
            "不是有效加密包"
        );
        let c = client()?;
        ensure!(
            self.private()? || public,
            "仓库为公开或已变为公开，已停止上传，请手动确认"
        );
        let req = match self.provider.as_str() {
            "webdav" => c
                .put(self.dav(name)?)
                .basic_auth(&self.user, Some(&self.token))
                .header("If-None-Match", "*")
                .body(bytes),
            "github" | "gitee" => c
                .request(
                    if self.provider == "github" {
                        Method::PUT
                    } else {
                        Method::POST
                    },
                    format!("{}/contents/terntty-backups/{name}", self.repo()?),
                )
                .bearer_auth(&self.token)
                .json(
                    &json!({"content":STANDARD.encode(bytes),"message":"TernTTY encrypted backup"}),
                ),
            "microsoft" => c
                .put(format!("{}:/{name}:/content", self.app(&c)?))
                .bearer_auth(&self.token)
                .body(bytes),
            "google" => {
                let boundary = uid();
                let meta = json!({"name":name,"parents":["appDataFolder"]});
                let mut body=format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
                body.extend(bytes);
                body.extend(format!("\r\n--{boundary}--\r\n").bytes());
                c.post("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart")
                    .bearer_auth(&self.token)
                    .header(
                        "Content-Type",
                        format!("multipart/related; boundary={boundary}"),
                    )
                    .body(body)
            }
            _ => bail!("无效目标"),
        };
        checked(req)?;
        Ok(())
    }
    pub fn list(&self) -> Result<Vec<Value>> {
        let c = client()?;
        let mut out = vec![];
        if self.provider == "webdav" {
            let res = checked(
                c.request(Method::from_bytes(b"PROPFIND")?, self.dav("")?)
                    .basic_auth(&self.user, Some(&self.token))
                    .header("Depth", "1")
                    .header("Content-Type", "application/xml")
                    .body(r#"<propfind xmlns="DAV:"><prop><resourcetype/></prop></propfind>"#),
            )?;
            for name in dav_list(&bounded(res, MAX_ARCHIVE)?)? {
                out.push(json!({"name":name,"id":name}))
            }
        } else {
            let url = match self.provider.as_str() {
                "github" | "gitee" => format!("{}/contents/terntty-backups", self.repo()?),
                "microsoft" => format!(
                    "{}/children?$select=id,name&$top=200&$orderby=name%20desc",
                    self.app(&c)?
                ),
                "google" => format!(
                    "{DRIVE}?spaces=appDataFolder&q=trashed%3Dfalse&fields=files(id,name)&orderBy=createdTime%20desc&pageSize=1000"
                ),
                _ => bail!("未知来源"),
            };
            let data = parse(c.get(url).bearer_auth(&self.token))?;
            let entries = match self.provider.as_str() {
                "microsoft" => &data["value"],
                "google" => &data["files"],
                _ => &data,
            };
            for entry in entries.as_array().context("无法读取备份列表")? {
                let Some(name) = entry["name"].as_str().filter(|s| file(s)) else {
                    continue;
                };
                let fid = if self.oauth() {
                    entry["id"].as_str().unwrap_or("")
                } else {
                    name
                };
                out.push(json!({"name":name,"id":fid}));
            }
        }
        out.sort_by(|a, b| b["name"].as_str().cmp(&a["name"].as_str()));
        Ok(out)
    }
    pub fn download(&self, name: &str) -> Result<Vec<u8>> {
        let c = client()?;
        ensure!(self.oauth() || file(name), "请选择有效的备份文件");
        let response = match self.provider.as_str() {
            "webdav" => checked(
                c.get(self.dav(name)?)
                    .basic_auth(&self.user, Some(&self.token)),
            )?,
            "github" | "gitee" => {
                let req = c
                    .get(format!("{}/contents/terntty-backups/{name}", self.repo()?))
                    .bearer_auth(&self.token);
                if self.provider == "gitee" {
                    let data = parse(req)?;
                    let encoded = data["content"]
                        .as_str()
                        .context("读取仓库文件失败")?
                        .replace(['\n', '\r'], "");
                    ensure!(encoded.len() <= MAX_ARCHIVE * 4 / 3 + 4, "备份文件过大");
                    return Ok(STANDARD.decode(encoded)?);
                }
                checked(req.header("Accept", "application/vnd.github.raw+json"))?
            }
            "google" => checked(
                c.get(format!("{DRIVE}/{}?alt=media", id(name)?))
                    .bearer_auth(&self.token),
            )?,
            "microsoft" => {
                let r = send(
                    c.get(format!("{GRAPH}/items/{}/content", id(name)?))
                        .bearer_auth(&self.token),
                )?;
                if r.status().is_redirection() {
                    let dest = r
                        .headers()
                        .get("location")
                        .context("没有下载地址")?
                        .to_str()?;
                    checked(c.get(dest))?
                } else {
                    ensure!(r.status().is_success(), "下载失败");
                    r
                }
            }
            _ => bail!("未知来源"),
        };
        bounded(response, MAX_ARCHIVE)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_and_paths() {
        for private in [true, false] {
            assert_eq!(
                visibility(&json!({"full_name":"a/b","private":private}), "a/b").unwrap(),
                private
            )
        }
        assert!(visibility(&json!({"full_name":"x/y","private":true}), "a/b").is_err());
        assert!(visibility(&json!({"full_name":"a/b"}), "a/b").is_err());
        assert!(!file("tern-../x.ternbak"));
        assert_eq!(dav_list(br#"<D:multistatus xmlns:D="DAV:"><D:href>/a/tern-1.ternbak</D:href><D:href>/a/other</D:href></D:multistatus>"#).unwrap(),vec!["tern-1.ternbak"]);
    }
}

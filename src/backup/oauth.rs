use super::cloud::{Target, client, parse};
use crate::uid;
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use ring::digest::{SHA256, digest};
use std::{
    io::{Read, Write},
    net::TcpListener,
    time::{Duration, Instant},
};

pub fn configured(google: bool) -> &'static str {
    if google {
        option_env!("TERN_GOOGLE_CLIENT_ID").unwrap_or("")
    } else {
        option_env!("TERN_MICROSOFT_CLIENT_ID").unwrap_or("")
    }
}
pub fn login(t: &mut Target, refresh: bool, valid: impl Fn() -> bool) -> Result<()> {
    let google = t.provider == "google";
    if t.client.is_empty() {
        t.client = configured(google).to_string();
        if google {
            t.client_secret = option_env!("TERN_GOOGLE_CLIENT_SECRET")
                .unwrap_or("")
                .to_string();
        }
    }
    ensure!(
        !t.client.is_empty(),
        "此发行包没有预置应用 ID，请配置桌面 OAuth 客户端"
    );
    let (base, token, scope) = if google {
        (
            "https://accounts.google.com/o/oauth2/v2/auth",
            "https://oauth2.googleapis.com/token",
            "https://www.googleapis.com/auth/drive.appdata",
        )
    } else {
        (
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            "offline_access https://graph.microsoft.com/Files.ReadWrite.AppFolder",
        )
    };
    let mut fields = vec![("client_id", t.client.clone())];
    if google && !t.client_secret.is_empty() {
        fields.push(("client_secret", t.client_secret.clone()))
    }
    if refresh {
        ensure!(!t.refresh.is_empty(), "请重新登录云盘并保存计划");
        fields.extend([
            ("grant_type", "refresh_token".into()),
            ("refresh_token", t.refresh.clone()),
        ]);
    } else {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let origin = format!(
            "{}:{}",
            if google { "127.0.0.1" } else { "localhost" },
            listener.local_addr()?.port()
        );
        let redirect = format!("http://{origin}/");
        let state = uid();
        let verifier = uid() + &uid();
        let challenge = URL_SAFE_NO_PAD.encode(digest(&SHA256, verifier.as_bytes()));
        let mut url = Url::parse(base)?;
        url.query_pairs_mut().extend_pairs([
            ("client_id", t.client.as_str()),
            ("redirect_uri", &redirect),
            ("response_type", "code"),
            ("scope", scope),
            ("state", &state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("prompt", if google { "consent" } else { "select_account" }),
        ]);
        if google {
            url.query_pairs_mut().append_pair("access_type", "offline");
        }
        webbrowser::open(url.as_str()).map_err(|_| anyhow::anyhow!("请先配置系统默认浏览器"))?;
        let start = Instant::now();
        let code = loop {
            ensure!(
                start.elapsed() < Duration::from_secs(150) && valid(),
                "登录已取消或超时"
            );
            let (mut stream, _) = match listener.accept() {
                Ok(pair) => pair,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            stream.set_read_timeout(Some(Duration::from_secs(2)))?;
            let mut buf = [0; 16384];
            let mut size = 0;
            while size < buf.len() {
                let Ok(n) = stream.read(&mut buf[size..]) else {
                    break;
                };
                if n == 0 {
                    break;
                }
                size += n;
                if buf[..size].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let req = String::from_utf8_lossy(&buf[..size]);
            let Some(path) = req
                .lines()
                .next()
                .and_then(|l| l.strip_prefix("GET /?"))
                .and_then(|l| l.split_once(' '))
                .map(|p| p.0)
            else {
                continue;
            };
            if !req
                .lines()
                .any(|l| l.eq_ignore_ascii_case(&format!("host: {origin}")))
            {
                continue;
            }
            let Ok(reply) = Url::parse(&format!("{redirect}?{path}")) else {
                continue;
            };
            let field = |key: &str| {
                reply
                    .query_pairs()
                    .find(|(k, _)| k == key)
                    .map(|(_, v)| v.into_owned())
            };
            if field("state").as_ref() != Some(&state) {
                continue;
            }
            let _=stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nConnection: close\r\n\r\nReturn to TernTTY. You can close this tab.");
            let Some(code) = field("code") else {
                bail!("登录已取消或授权失败")
            };
            break code;
        };
        fields.extend([
            ("grant_type", "authorization_code".into()),
            ("code", code),
            ("code_verifier", verifier),
            ("redirect_uri", redirect),
        ]);
    }
    let data = parse(client()?.post(token).form(&fields))?;
    t.token = data["access_token"]
        .as_str()
        .context("云盘授权失败")?
        .into();
    if let Some(refresh) = data["refresh_token"].as_str() {
        t.refresh = refresh.into();
    }
    Ok(())
}

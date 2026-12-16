//! A signed plugin can request host UI for a resource, never a command or local file handle.
use super::{authorized_package, binding, load};
use crate::{
    Device, Hub, IpcResult, Sessions, err,
    policy::Action,
    ssh,
    store::{Access, uid},
    terminal,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{io::Write, process::Stdio, time::Duration};
use tauri::{
    Emitter, Manager,
    ipc::{Channel, Response},
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Docker,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Capabilities {
    provider: Provider,
    pub files: bool,
    pub terminal: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    plugin: String,
    revision: String,
    parent: String,
    id: String,
}

#[derive(Clone, Copy)]
enum Right {
    Read,
    Write,
    Terminal,
}

impl Target {
    fn check(&self, app: &tauri::AppHandle, right: Right) -> Result<(Device, String)> {
        ensure!(crate::docker::valid_id(&self.id), "资源 ID 无效");
        let target = app
            .state::<Sessions>()
            .lock()
            .unwrap()
            .get(&self.parent)
            .and_then(|s| s.workspace.target.as_ref().map(|(d, _)| d.clone()))
            .context("原 SSH 已断开，请重新打开容器")?;
        let hub = app.state::<Hub>();
        let guard = hub.lock().unwrap();
        let db = &guard.db;
        let (pkg, key) = authorized_package(db, &self.plugin, &self.revision, Some(&target))?;
        let capabilities = pkg.meta.workspace.context("插件未声明工作区")?;
        let (dev, secret) = db.device(&key)?;
        match right {
            Right::Terminal => ensure!(
                capabilities.terminal
                    && dev.access == Access::All
                    && load(db, &self.plugin)?.is_some_and(|i| i.terminal_scopes.contains(&key)),
                "请先授予设备全部权限并单独授权容器终端"
            ),
            Right::Write => ensure!(
                capabilities.files && matches!(dev.access, Access::Write | Access::All),
                "设备未开放容器写入"
            ),
            Right::Read => ensure!(
                capabilities.files && dev.access != Access::Off,
                "设备未开放容器文件"
            ),
        }
        Ok((dev, secret))
    }
    fn live(&self, app: &tauri::AppHandle, dev: &Device) -> Result<bool> {
        if !app
            .state::<Sessions>()
            .lock()
            .unwrap()
            .contains_key(&self.parent)
        {
            return Ok(false);
        }
        let hub = app.state::<Hub>();
        let guard = hub.lock().unwrap();
        let db = &guard.db;
        let (now, _) = db.device(&dev.id)?;
        Ok(now.access == Access::All
            && binding(dev) == binding(&now)
            && load(db, &self.plugin)?.is_some_and(|i| {
                i.enabled
                    && i.revision == self.revision
                    && i.terminal_scopes.contains(&dev.id)
                    && i.scopes.get(&dev.id) == Some(&binding(dev))
            }))
    }
    async fn confirm(&self, app: &tauri::AppHandle, dev: &Device, what: &str) -> Result<()> {
        let dialog = app
            .dialog()
            .message(format!(
                "{} ({})\n容器 {}\n{}\n更改可能影响挂载的数据，容器层的修改在重建后会丢失。",
                dev.name, dev.host, self.id, what
            ))
            .title("TernTTY · Docker")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel);
        ensure!(
            tokio::task::spawn_blocking(move || dialog.blocking_show()).await?,
            "已取消操作"
        );
        Ok(())
    }

    pub async fn files(
        &self,
        app: &tauri::AppHandle,
        device: &str,
        file: File,
        progress: Channel<Value>,
    ) -> Result<Value> {
        let right = match file.op.as_str() {
            "read" | "list" | "download" => Right::Read,
            "write" | "create" | "mkdir" | "rename" | "delete" | "rmdir" | "upload" => Right::Write,
            _ => bail!("不支持此文件操作"),
        };
        let (dev, _) = self.check(app, right)?;
        ensure!(dev.id == device, "设备不匹配");
        let action = format!("容器 {} · {}", &self.id[..12], file.op);
        if matches!(right, Right::Write) {
            self.confirm(
                app,
                &dev,
                &format!("确认 {} {} {} ？", file.op, file.path, file.to),
            )
            .await?;
        }
        let (now, secret) = self.check(app, right)?;
        ensure!(dev == now, "设备授权已改变");
        let result = file
            .run(&dev, &secret, &self.id, false, Some(&progress))
            .await;
        let _ = app.state::<Hub>().lock().unwrap().db.log(
            &dev.name,
            &action,
            if result.is_ok() { "完成" } else { "失败" },
        );
        self.check(app, right)?;
        let mut data = result?;
        if let Some(entries) = data.get_mut("entries") {
            let rows = entries.take();
            for chunk in rows.as_array().context("无效目录")?.chunks(200) {
                progress.send(json!({"path":data["path"],"entries":chunk}))?;
            }
            progress.send(json!({"stage":"done"}))?;
        }
        Ok(data)
    }
}

#[derive(Default)]
pub struct File {
    pub op: String,
    pub path: String,
    pub content: String,
    pub expected: Option<String>,
    pub replace: bool,
    pub to: String,
    pub local: Option<String>,
}
impl File {
    pub fn agent(a: &Action, expected: Option<String>) -> Result<Self> {
        let (op, path) = match a {
            Action::List { path } => ("list", path),
            Action::Read { path } => ("read", path),
            Action::Mkdir { path } => ("mkdir", path),
            Action::Write {
                path,
                content,
                overwrite,
            } => {
                return Ok(Self {
                    op: if *overwrite { "write" } else { "create" }.into(),
                    path: path.clone(),
                    content: content.clone(),
                    expected,
                    ..Self::default()
                });
            }
            _ => bail!("无效的文件请求"),
        };
        Ok(Self {
            op: op.into(),
            path: path.clone(),
            ..Self::default()
        })
    }
    pub async fn run(
        self,
        dev: &Device,
        secret: &str,
        id: &str,
        agent: bool,
        progress: Option<&Channel<Value>>,
    ) -> Result<Value> {
        const MAX: usize = 16 * 1024 * 1024;
        ensure!(crate::docker::valid_id(id), "容器 ID 无效");
        ensure!(
            self.op != "write"
                || self
                    .expected
                    .as_deref()
                    .is_some_and(crate::docker::valid_id),
            "缺少文件版本"
        );
        ensure!(
            self.content.len() <= crate::sftp::TEXT_LIMIT && !self.content.contains('\0'),
            "仅支持 2 MiB 以内的文本"
        );
        let payload = if self.op == "upload" {
            let mut bytes = Vec::new();
            tokio::fs::File::open(self.local.as_ref().context("缺少本机路径")?)
                .await?
                .take((MAX + 1) as u64)
                .read_to_end(&mut bytes)
                .await?;
            ensure!(bytes.len() <= MAX, "容器文件传输上限 16 MiB");
            bytes
        } else {
            self.content.into_bytes()
        };
        let replace = self.op == "write" || (self.op == "upload" && self.replace);
        let header = json!({"id":id,"op":self.op,"path":self.path,"to":self.to,"expected":self.expected,"replace":replace,"agent":agent,"size":payload.len()});
        let script = STANDARD.encode(include_str!("docker_files.py").replace("\r\n", "\n"));
        let mut cmd = ssh::command(dev, secret, false)?;
        cmd.arg(&dev.host)
            .arg(format!(
                "/usr/bin/python3 -I -c 'import base64;exec(base64.b64decode(b\"{script}\"))'"
            ))
            .stdin(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = ssh::spawn(cmd)?;
        let mut input = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap().take((MAX + 65536) as u64);
        let mut buf = Vec::new();
        let send = async {
            input.write_all(format!("{header}\n").as_bytes()).await?;
            for (n, chunk) in payload.chunks(131072).enumerate() {
                input.write_all(chunk).await?;
                if let Some(p) = progress {
                    let _ = p.send(json!(n * 131072 + chunk.len()));
                }
            }
            drop(input);
            Ok::<_, std::io::Error>(())
        };
        let status = tokio::time::timeout(Duration::from_secs(48), async {
            tokio::try_join!(send, output.read_to_end(&mut buf), child.wait())
        })
        .await
        .context("容器文件操作超时，请核对远端状态")??
        .2;
        ensure!(status.success(), "请检查 SSH 和远端 /usr/bin/python3");
        let pos = buf
            .iter()
            .position(|b| *b == b'\n')
            .context("容器响应无效")?;
        let response: Value = serde_json::from_slice(&buf[..pos])?;
        if let Some(error) = response["error"].as_str() {
            bail!("{error}")
        }
        if self.op == "download" {
            let path = std::path::Path::new(self.local.as_ref().context("缺少本机路径")?);
            let bytes = &buf[pos + 1..];
            ensure!(
                bytes.len() <= MAX
                    && response["size"] == bytes.len()
                    && response["revision"] == super::hex(bytes),
                "下载内容不完整"
            );
            let mut tmp = tempfile::NamedTempFile::new_in(path.parent().context("无效路径")?)?;
            tmp.write_all(bytes)?;
            if self.replace {
                ensure!(path.symlink_metadata()?.is_file(), "只能覆盖普通文件");
                tmp.persist(path)?;
            } else {
                tmp.persist_noclobber(path)?;
            }
        }
        Ok(response)
    }
}

#[tauri::command]
pub async fn resource_terminal(
    app: tauri::AppHandle,
    target: Target,
    size: [u16; 2],
    output: Channel<Response>,
) -> IpcResult<String> {
    start_terminal(app, target, size, output).await.map_err(err)
}
async fn start_terminal(
    app: tauri::AppHandle,
    target: Target,
    size: [u16; 2],
    output: Channel<Response>,
) -> Result<String> {
    let (dev, _) = target.check(&app, Right::Terminal)?;
    target
        .confirm(
            &app,
            &dev,
            "进入交互终端？键入的命令不受 MCP 命令过滤限制。",
        )
        .await?;
    let (now, secret) = target.check(&app, Right::Terminal)?;
    ensure!(dev == now, "设备已更改");
    let mut cmd = ssh::command(&dev, &secret, true)?;
    cmd.args(["-o","ClearAllForwardings=yes","-o","RemoteCommand=none"]).arg(&dev.host)
        .arg(format!("for s in /bin/bash /bin/sh /bin/ash; do if /usr/bin/docker exec {} $s -c : >/dev/null 2>&1; then exec /usr/bin/docker exec -it {} $s; fi; done; echo '容器已停止、无权限或缺少 bash/sh/ash'; exit 1",target.id,target.id));
    let id = uid();
    let key = id.clone();
    let state = app.state::<Sessions>().inner().clone();
    let events = app.clone();
    {
        let mut guard = state.lock().unwrap();
        ensure!(guard.contains_key(&target.parent), "原 SSH 已断开");
        let session = terminal::start_command(None, cmd, size, output, move |code| {
            let old = events.state::<Sessions>().lock().unwrap().remove(&key);
            drop(old);
            let _ = events.emit("session-end", json!({"id":key,"code":code}));
        })?;
        guard.insert(id.clone(), session);
    }
    let _ = app
        .state::<Hub>()
        .lock()
        .unwrap()
        .db
        .log(&dev.name, "容器终端", &target.id[..12]);
    let key = id.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if !state.lock().unwrap().contains_key(&key) {
                break;
            }
            if !target.live(&app, &dev).unwrap_or(false) {
                let old = state.lock().unwrap().remove(&key);
                drop(old);
                break;
            }
        }
    });
    Ok(id)
}

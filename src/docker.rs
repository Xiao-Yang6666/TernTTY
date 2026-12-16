//! Restricted host adapter. No shell strings or target IDs from Wasm.
use crate::docker_logs::{Mode, Query};
use crate::{Device, providers, ssh, store::Access};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub enum Operation {
    List,
    Stats,
    Details { id: String },
    Logs { id: String, tail: u16 },
    Analyze { mode: Mode, query: Query },
    Start { id: String },
    Stop { id: String },
    Restart { id: String },
}
pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit())
}
impl Operation {
    pub fn title(&self) -> &'static str {
        match self {
            Self::Details { .. } => "Docker 容器详情",
            Self::Stats => "Docker 资源用量",
            Self::List => "Docker 容器列表",
            Self::Logs { .. } => "Docker 容器日志",
            Self::Analyze { mode, .. } => mode.title(),
            Self::Start { .. } => "启动容器",
            Self::Stop { .. } => "停止容器",
            Self::Restart { .. } => "重启容器",
        }
    }
    pub(crate) fn write(&self) -> Option<(&'static str, &str)> {
        match self {
            Self::Start { id } => Some(("start", id)),
            Self::Stop { id } => Some(("stop", id)),
            Self::Restart { id } => Some(("restart", id)),
            _ => None,
        }
    }
    pub fn check(&self, access: &Access) -> Result<()> {
        if let Self::Analyze { mode, query } = self {
            ensure!(valid_id(&query.container), "容器 ID 无效");
            return query.check(*mode);
        }
        if self.write().is_some() {
            ensure!(
                matches!(access, Access::Write | Access::All),
                "设备未开放读写权限"
            );
        }
        self.command()?;
        Ok(())
    }
    fn command(&self) -> Result<String> {
        if let Some((verb, id)) = self.write() {
            ensure!(valid_id(id), "容器 ID 无效");
            return Ok(format!("/usr/bin/docker {verb} {id}"));
        }
        if let Self::Logs { id, tail } = self {
            ensure!(
                valid_id(id) && matches!(tail, 100 | 200 | 500 | 1000),
                "日志请求无效"
            );
            return Ok(format!(
                "/usr/bin/docker logs --timestamps --tail {tail} {id} 2>&1"
            ));
        }
        if let Self::Details { id } = self {
            ensure!(valid_id(id), "容器 ID 无效");
            // Project only display fields. Never return environment variables or raw inspect data.
            let template = r#"{{if .State.Health}}{{.State.Health.Status}}{{else}}—{{end}} | {{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}  {{end}} | {{range .Mounts}}{{.Source}} → {{.Destination}} ({{if .RW}}rw{{else}}ro{{end}})  {{end}}"#;
            return Ok(format!(
                "/usr/bin/docker inspect --type container --format '{template}' {id}"
            ));
        }
        if matches!(self, Self::Stats) {
            return Ok("/usr/bin/docker stats --no-stream --no-trunc --format '{{.ID}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'".into());
        }
        Ok("/usr/bin/docker ps -a --no-trunc --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}\t{{.CreatedAt}}\t{{.Label \"com.docker.compose.project\"}}\t{{.Label \"com.docker.compose.service\"}}'".into())
    }
    pub async fn confirm(&self, app: &tauri::AppHandle, dev: &Device) -> Result<()> {
        let Some((_, id)) = self.write() else {
            return Ok(());
        };
        let message = format!(
            "{}？\n设备：{} ({})\n容器：{}\n操作可能改变服务状态或中断连接。",
            self.title(),
            dev.name,
            dev.host,
            id
        );
        let dialog = app
            .dialog()
            .message(message)
            .title("TernTTY · Docker")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel);
        let confirmed = tokio::task::spawn_blocking(move || dialog.blocking_show()).await?;
        ensure!(confirmed, "已取消操作");
        Ok(())
    }
}
fn containers(text: &str) -> Result<Value> {
    let mut list = vec![];
    for line in text.lines().filter(|l| !l.is_empty()) {
        let mut cols = line.splitn(9, '\t');
        let id = cols.next().unwrap_or_default();
        ensure!(valid_id(id), "Docker 返回了无法识别的容器 ID");
        let [name, image, state, status, ports, created] = std::array::from_fn(|_| cols.next());
        let created = created.context("Docker 输出格式不受支持")?;
        list.push(json!({"id":id,"name":name,"image":image,"state":state,"status":status,"ports":ports,"created":created,"project":cols.next().unwrap_or_default(),"service":cols.next().unwrap_or_default()}));
    }
    Ok(json!({"containers":list}))
}
fn stats(text: &str) -> Result<Value> {
    let mut rows = vec![];
    for line in text.lines().filter(|l| !l.is_empty()) {
        let parts: Vec<_> = line.split('\t').collect();
        ensure!(
            parts.len() == 4 && valid_id(parts[0]),
            "无法解析 Docker 资源用量"
        );
        rows.push(json!({"id":parts[0],"cpu":parts[1],"memory":parts[2],"percent":parts[3]}));
    }
    Ok(json!({"stats":rows}))
}
pub async fn collect(dev: &Device, secret: &str, op: &Operation) -> Result<Value> {
    if let Operation::Analyze { mode, query } = op {
        return query.run(*mode, dev, secret).await;
    }
    let mut cmd = ssh::command(dev, secret, false)?;
    cmd.arg(&dev.host).arg(op.command()?);
    let (out, err, status) = providers::run(cmd, 35).await?;
    ensure!(
        status != 255,
        "Docker 独立 SSH 连接失败，请检查认证与主机指纹"
    );
    ensure!(
        status != 127,
        "未找到 /usr/bin/docker，请在设备上检查 Docker 安装"
    );
    ensure!(
        status == 0,
        "Docker 请求失败，请检查权限或容器状态：{}",
        if err.is_empty() { &out } else { &err }
            .chars()
            .take(300)
            .collect::<String>()
    );
    match op {
        Operation::List => containers(&out),
        Operation::Stats => stats(&out),
        Operation::Details { .. } => Ok(json!({"details":out.trim()})),
        Operation::Logs { .. } => Ok(json!({"logs":out})),
        _ => Ok(json!({"ok":true})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped_commands() {
        let id = "b".repeat(64);
        let op = Operation::Restart { id: id.clone() };
        for access in [Access::Read, Access::Off] {
            assert!(op.check(&access).is_err())
        }
        for access in [Access::Write, Access::All] {
            assert!(op.check(&access).is_ok())
        }
        assert!(
            Operation::Logs {
                id: id.clone(),
                tail: 200
            }
            .check(&Access::Read)
            .is_ok()
        );
        assert!(
            Operation::Logs {
                id: id.clone(),
                tail: 0
            }
            .check(&Access::Read)
            .is_err()
        );
        assert!(
            Operation::Stop {
                id: format!("{id};id")
            }
            .check(&Access::All)
            .is_err()
        );
        assert!(serde_json::from_value::<Operation>(json!({"op":"exec","id":id})).is_err());
        assert_eq!(
            containers(&format!("{id}\tapi\timage\trunning\tUp 1h\t\t2026-01-01\n")).unwrap()["containers"]
                [0]["name"],
            "api"
        );
        assert_eq!(
            containers(&format!(
                "{id}\tweb\timage\trunning\tUp\t\ttoday\tshop\tapi"
            ))
            .unwrap()["containers"][0]["project"],
            "shop"
        );
        assert_eq!(
            stats(&format!("{id}\t2%\t1GiB / 4GiB\t25%")).unwrap()["stats"][0]["cpu"],
            "2%"
        );
        assert!(stats("bad input").is_err());
        assert!(Operation::Stats.check(&Access::Read).is_ok());
        assert!(containers("noise").is_err());
    }
}

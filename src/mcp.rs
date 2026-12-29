use crate::{
    plugins::mcp_tools,
    policy::{self, Action, Decision, QueryPlan},
    sftp::Sftp,
    ssh,
    store::{Access, Store, now, protect, uid},
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, Write},
    sync::atomic::{AtomicU64, Ordering},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, oneshot, watch};

const ADDRESS: &str = if cfg!(debug_assertions) {
    "127.0.0.1:17843"
} else {
    "127.0.0.1:17842"
};
pub fn endpoint() -> String {
    format!("http://{ADDRESS}/mcp")
}
pub const DEFAULT_APPROVAL_TTL: u64 = 90;
pub const MAX_APPROVAL_TTL: u64 = 300;
pub const BRIDGE_TTL: u64 = MAX_APPROVAL_TTL + 300 + 30;

pub fn approval_ttl(prefs: &Value) -> u64 {
    prefs["approvalTtl"]
        .as_u64()
        .filter(|value| (30..=MAX_APPROVAL_TTL).contains(value))
        .unwrap_or(DEFAULT_APPROVAL_TTL)
}

struct IdleSftp {
    client: Sftp,
    device: crate::store::Device,
    last_used: Instant,
}

/// MCP-only SFTP connections. UI transfer connections deliberately never enter this pool.
pub struct McpSftpPool {
    idle: Mutex<HashMap<(String, u64), IdleSftp>>,
    permits: Arc<Semaphore>,
    max_idle: usize,
    idle_ttl: Duration,
    epoch: AtomicU64,
    revoked: watch::Sender<u64>,
}

impl McpSftpPool {
    pub fn new() -> Arc<Self> {
        let (revoked, _) = watch::channel(0);
        Arc::new(Self {
            idle: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(8)),
            max_idle: 8,
            idle_ttl: Duration::from_secs(120),
            epoch: AtomicU64::new(0),
            revoked,
        })
    }

    fn take(&self, key: &(String, u64), device: &crate::store::Device) -> Option<Sftp> {
        let mut idle = self.idle.lock().ok()?;
        let entry = idle.remove(key)?;
        if entry.last_used.elapsed() >= self.idle_ttl || !entry.device.same_connection(device) {
            return None;
        }
        Some(entry.client)
    }

    fn put(&self, key: (String, u64), device: crate::store::Device, client: Sftp) {
        let mut idle = self.idle.lock().unwrap();
        if idle.len() >= self.max_idle
            && let Some(oldest) = idle
                .iter()
                .min_by_key(|(_, value)| value.last_used)
                .map(|(key, _)| key.clone())
        {
            idle.remove(&oldest);
        }
        idle.insert(
            key,
            IdleSftp {
                client,
                device,
                last_used: Instant::now(),
            },
        );
    }

    fn invalidate(&self, epoch: u64) {
        self.epoch.store(epoch, Ordering::Release);
        self.idle.lock().unwrap().clear();
        let _ = self.revoked.send(epoch);
    }

    fn subscribe(&self) -> watch::Receiver<u64> {
        self.revoked.subscribe()
    }

    async fn connect(&self, device: &crate::store::Device, secret: &str) -> Result<Sftp> {
        let permit = self.permits.clone().acquire_owned().await?;
        let result = Sftp::connect(device, secret).await;
        drop(permit);
        result
    }

    pub fn prune(&self) {
        self.idle
            .lock()
            .unwrap()
            .retain(|_, value| value.last_used.elapsed() < self.idle_ttl);
    }
}

pub struct Pending {
    pub info: Value,
    pub sender: oneshot::Sender<bool>,
}
pub struct Backend {
    pub db: Store,
    pub pending: HashMap<String, Pending>,
    pub enabled: bool,
    pub token: String,
    pub error: String,
    pub epoch: u64,
    pub pool: Arc<McpSftpPool>,
    next_ticket: u64,
}
impl Backend {
    pub fn new(db: Store) -> Result<Self> {
        let load_token = || -> Result<String> {
            Ok(match db.get("mcp_key")? {
                Some(token) => protect(&token, false)?,
                None => {
                    let token = uid() + &uid();
                    db.put("mcp_key", &protect(&token, true)?)?;
                    token
                }
            })
        };
        let mut enabled = db.get("mcp_start")?.or(db.get("enabled")?).as_deref() == Some("1");
        db.put("mcp_start", if enabled { "1" } else { "0" })?;
        let mut error = String::new();
        let token = match load_token() {
            Ok(v) => v,
            Err(_) => {
                enabled = false;
                error = "系统凭据库不可用，请解锁后重启应用".into();
                uid() + &uid()
            }
        };
        Ok(Self {
            db,
            pending: HashMap::new(),
            enabled,
            token,
            error,
            epoch: 0,
            pool: McpSftpPool::new(),
            next_ticket: 0,
        })
    }
    pub fn invalidate(&mut self) {
        self.epoch += 1;
        for (_, item) in self.pending.drain() {
            let _ = item.sender.send(false);
        }
        self.pool.invalidate(self.epoch);
    }
    pub fn set_enabled(&mut self, value: bool, rotate: bool) -> Result<()> {
        if !value && self.error.starts_with("MCP 端口占用") {
            self.error.clear();
        }
        ensure!(self.error.is_empty() || !value, "{}", self.error);
        if rotate {
            let token = uid() + &uid();
            self.db.put("mcp_key", &protect(&token, true)?)?;
            self.token = token;
        }
        self.db.put("enabled", if value { "1" } else { "0" })?;
        self.enabled = value;
        self.invalidate();
        self.db.log(
            "MCP",
            "接入设置",
            if rotate {
                "令牌已重置"
            } else if value {
                "已启用"
            } else {
                "已暂停"
            },
        )?;
        Ok(())
    }
    pub fn answer(&mut self, id: &str, yes: bool) -> Result<()> {
        let item = self.pending.remove(id).context("审批已失效")?;
        ensure!(
            item.info["expires"].as_u64().unwrap_or(0) > now(),
            "审批已过期"
        );
        item.sender
            .send(yes)
            .map_err(|_| anyhow::anyhow!("请求已结束"))
    }
}
pub type Hub = Arc<Mutex<Backend>>;

struct Ticket {
    hub: Hub,
    id: String,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        if let Ok(mut app) = self.hub.lock() {
            app.pending.remove(&self.id);
        }
    }
}

fn tools(db: &Store) -> Result<Value> {
    let mut list = vec![];
    for (name, desc, fields) in [
        (
            "list_devices",
            "列出已授权的 SSH 设备、权限、文件目录和支持的命令",
            vec![],
        ),
        (
            "run_shell",
            "仅全部权限设备可通过非交互 sh 执行脚本。文件根目录不限制 Shell。超时后远端状态未知。",
            vec!["device", "command"],
        ),
        (
            "exec_command",
            "在设备上执行单条内置命令，命令模板见 list_devices",
            vec!["device", "command"],
        ),
        (
            "list_dir",
            "查看授权目录的文件列表，使用绝对路径",
            vec!["device", "path"],
        ),
        (
            "read_file",
            "读取 UTF-8 文本，最多 64 KiB",
            vec!["device", "path"],
        ),
        (
            "write_file",
            "新建 UTF-8 文件，覆盖已有文件须显式开启 overwrite，按设备策略审批",
            vec!["device", "path", "content"],
        ),
        ("make_dir", "在授权目录下新建目录", vec!["device", "path"]),
    ] {
        let mut properties = json!({});
        for field in &fields {
            properties[*field] = json!({"type":"string"});
        }
        if name == "run_shell" {
            properties["cwd"] = json!({"type":"string","minLength":1});
            properties["timeout_secs"] =
                json!({"type":"integer","default":120,"description":"自动限制为 5–300 秒"});
            properties["command"] = json!({"type":"string","minLength":1,"description":"UTF-8 脚本，最多 32 KiB，禁止 NUL"});
        }
        if name == "write_file" {
            properties["overwrite"] = json!({"type":"boolean","default":false});
        }
        list.push(json!({"name":name,"description":desc,"inputSchema":{"type":"object","properties":properties,"required":fields,"additionalProperties":false}}));
    }
    list.extend(mcp_tools::schemas(db)?);
    Ok(json!({"tools":list}))
}

fn approval_prefs(db: &Store) -> Value {
    db.get("prefs")
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_else(|| json!({}))
}

fn capability_risks(access: Access) -> Vec<&'static str> {
    match access {
        Access::Off => vec![],
        Access::Read => vec!["query"],
        Access::Write => vec!["query", "change", "overwrite"],
        Access::All => vec!["query", "change", "overwrite", "service", "shell"],
    }
}
// Do not serialize the result or an error into audit records. Only accept
// typed fields, even if a future transport changes its result shape.
fn shell_status(decision: &str, started: Instant, result: Option<&Value>) -> String {
    let value = result.unwrap_or(&Value::Null);
    json!({
        "decision": decision,
        "elapsedMs": started.elapsed().as_millis(),
        "exitCode":value["exitCode"].as_i64(),
        "truncated":value["truncated"].as_bool(),
        "timedOut":value["timedOut"].as_bool()
    })
    .to_string()
}

async fn call(hub: &Hub, params: &Value, epoch: u64) -> Result<Value> {
    let name = params["name"].as_str().context("缺少工具名称")?;
    if name == "list_devices" {
        let app = hub.lock().unwrap();
        ensure!(app.enabled && app.epoch == epoch, "授权已变更");
        let devices:Vec<_>=app.db.devices()?.into_iter().filter(|dev|dev.access!=Access::Off).map(|dev|{
            json!({"device":dev.id,"name":dev.name,"access":dev.access,"approval":dev.mode,"root":dev.root,
                "shell_enabled":dev.access==Access::All,"files_enabled":policy::files_enabled(&dev),
                "environment":dev.environment,"risk":capability_risks(dev.access),
                "metadata":{"risk":"设备可请求的风险类别，按设备策略审批","environment":"设备环境标签"}})
        }).collect();
        app.db.log("MCP", "list_devices", "已查询")?;
        return Ok(
            json!({"devices":devices,"queries":policy::templates(),"docker_logs":"docker logs [--tail 1..1000] [--since 5m|1h|30s] [--timestamps] <container> (default: last 200 lines, no follow)","service_queries":["systemctl status","systemctl is-active","systemctl is-enabled"],"management_requires_all":policy::MANAGE}),
        );
    }
    let mut args = params["arguments"].as_object().context("缺少参数")?.clone();
    let id = args
        .remove("device")
        .and_then(|v| v.as_str().map(str::to_owned))
        .context("缺少设备 ID")?;
    let request_id = uid();
    let started = Instant::now();
    let (dev, secret, waiting, grant, action, summary) = {
        let mut app = hub.lock().unwrap();
        ensure!(app.enabled && epoch == app.epoch, "授权已变更");
        let (dev, secret) = app.db.device(&id).context("设备不可用")?;
        let (grant, action) = if name.starts_with("plugin_") {
            match mcp_tools::resolve(&app.db, &dev, name, Value::Object(args)) {
                Ok((grant, action)) => (Some(grant), action),
                Err(e) => {
                    app.db
                        .log(&dev.name, "插件 MCP 请求", "已拦截 · 无授权或参数无效")?;
                    return Err(e);
                }
            }
        } else {
            let kind = match name {
                "run_shell" => "run_shell",
                "exec_command" => "exec",
                "list_dir" => "list",
                "read_file" => "read",
                "write_file" => "write",
                "make_dir" => "mkdir",
                _ => bail!("未知工具"),
            };
            args.insert("kind".into(), json!(kind));
            let parsed = serde_json::from_value(Value::Object(args));
            if name == "run_shell" && parsed.is_err() {
                app.db.log(
                    &dev.name,
                    &dev.shell_audit(&request_id),
                    &shell_status("invalid", started, None),
                )?;
                bail!("run_shell 参数无效");
            }
            (None, parsed?)
        };
        let summary = if matches!(action, Action::RunShell { .. }) {
            ensure!(grant.is_none(), "插件不支持 run_shell");
            dev.shell_audit(&request_id)
        } else if grant.is_some() {
            format!("{name} · {}", action.summary())
        } else {
            action.summary()
        };
        let decision = policy::decide(&dev, &action);
        let risk = action.check(&dev).ok();
        let wait = match decision {
            Decision::Deny(reason) => {
                let status = if name == "run_shell" {
                    shell_status("denied", started, None)
                } else {
                    format!("已拦截 · {reason}")
                };
                app.db.log(&dev.name, &summary, &status)?;
                bail!("{reason}")
            }
            Decision::Allow(reason) => {
                let status = if name == "run_shell" {
                    shell_status("auto", started, None)
                } else {
                    format!("自动允许 · {reason}")
                };
                app.db.log(&dev.name, &summary, &status)?;
                None
            }
            Decision::Ask(reason) => {
                ensure!(app.pending.len() < 24, "待审批队列已满");
                let (sender, rx) = oneshot::channel();
                let key = request_id.clone();
                app.next_ticket += 1;
                let ttl = approval_ttl(&approval_prefs(&app.db));
                let preview = action.approval_preview();
                let info = json!({"id":key,"order":app.next_ticket,"device":dev.name,"host":dev.host,"summary":if grant.is_some(){name}else{preview["kind"].as_str().unwrap_or(name)},"reason":reason,
                    "plugin":grant.as_ref().map(|g|&g.plugin),"expires":now()+ttl,"environment":dev.environment,
                    "risk":risk,"action":preview,"access":dev.access,"mode":dev.mode});
                let expires = info["expires"]
                    .as_u64()
                    .unwrap_or(now() + DEFAULT_APPROVAL_TTL);
                app.db.log(&dev.name, &summary, "待确认")?;
                app.pending.insert(key.clone(), Pending { info, sender });
                Some((
                    Ticket {
                        hub: hub.clone(),
                        id: key,
                    },
                    rx,
                    expires,
                ))
            }
        };
        (dev, secret, wait, grant, action, summary)
    };
    if let Some((_ticket, rx, expires)) = waiting {
        let remaining = expires.saturating_sub(now());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(remaining);
        let outcome = match tokio::time::timeout_at(deadline, rx).await {
            Ok(Ok(true)) => "批准一次",
            Ok(Ok(false)) => "已拒绝",
            Ok(Err(_)) => "授权变更，审批取消",
            Err(_) => "审批超时",
        };
        let status = if name == "run_shell" {
            shell_status(outcome, started, None)
        } else {
            outcome.to_owned()
        };
        hub.lock().unwrap().db.log(&dev.name, &summary, &status)?;
        ensure!(outcome == "批准一次", "{outcome}");
    }
    {
        let app = hub.lock().unwrap();
        ensure!(
            app.enabled && epoch == app.epoch && app.db.device(&id)?.0 == dev,
            "授权或设备已变更"
        );
        if let Some(grant) = &grant {
            grant.check(&app.db, &dev)?;
        }
    }
    let run = async {
        match &action {
            Action::RunShell {
                command,
                cwd,
                timeout_secs,
            } => ssh::run_shell(&dev, &secret, command, cwd.as_deref(), *timeout_secs).await,
            Action::ContainerFile {
                container,
                action,
                expected,
            } => {
                ensure!(grant.is_some(), "缺少插件授权");
                crate::plugins::resources::File::agent(action, expected.clone())?
                    .run(&dev, &secret, container, true, None)
                    .await
            }
            Action::DockerQuery { mode, query } => {
                ensure!(grant.is_some(), "缺少插件授权");
                query.run(*mode, &dev, &secret).await
            }
            Action::Exec { command } if grant.is_some() && command == "docker ps -a" => {
                // Structured IDs without exposing untruncated command lines.
                crate::docker::collect(&dev, &secret, &crate::docker::Operation::List).await
            }
            Action::Exec { command } => match policy::parse_query(command)? {
                Some(QueryPlan::File(query)) => {
                    let pool = hub.lock().unwrap().pool.clone();
                    let mut client = match pool.take(&(dev.id.clone(), epoch), &dev) {
                        Some(client) => client,
                        None => pool.connect(&dev, &secret).await?,
                    };
                    let mut revoked = pool.subscribe();
                    tokio::select! {
                        result = client.query_file(&query) => {
                            let value = result?;
                            if hub.lock().unwrap().epoch == epoch { pool.put((dev.id.clone(), epoch), dev.clone(), client); }
                            Ok(value)
                        }
                        _ = revoked.changed() => bail!("设备授权已撤销"),
                    }
                }
                Some(QueryPlan::System { .. }) | None => ssh::exec(&dev, &secret, command).await,
            },
            _ => {
                let pool = hub.lock().unwrap().pool.clone();
                let mut client = match pool.take(&(dev.id.clone(), epoch), &dev) {
                    Some(client) => client,
                    None => pool.connect(&dev, &secret).await?,
                };
                let mut revoked = pool.subscribe();
                ensure!(hub.lock().unwrap().epoch == epoch, "设备授权已撤销");
                tokio::select! {
                    result = client.agent(&action) => {
                        let value = result?;
                        if hub.lock().unwrap().epoch == epoch { pool.put((dev.id.clone(), epoch), dev.clone(), client); }
                        Ok(value)
                    }
                    _ = revoked.changed() => bail!("设备授权已撤销"),
                }
            }
        }
    };
    let shell_timeout = match &action {
        Action::RunShell { timeout_secs, .. } => Some(*timeout_secs + 15),
        _ => None,
    };
    let result =
        match tokio::time::timeout(Duration::from_secs(shell_timeout.unwrap_or(50)), run).await {
            Ok(value) => value,
            Err(_) if shell_timeout.is_some() => Ok(ssh::shell_timed_out()),
            Err(_) => Err(anyhow::anyhow!("操作超时，远端状态待核对")),
        };
    let app = hub.lock().unwrap();
    if let Some(grant) = &grant
        && (!app.enabled || app.epoch != epoch || grant.check(&app.db, &dev).is_err())
    {
        app.db
            .log(&dev.name, &summary, "插件授权已撤销，结果已丢弃")?;
        bail!("授权已变更");
    }
    let status = match &result {
        Ok(value) if shell_timeout.is_some() => shell_status("finished", started, Some(value)),
        Err(_) if shell_timeout.is_some() => shell_status("failed", started, None),
        Ok(value) => value["exitCode"]
            .as_i64()
            .map(|code| format!("退出码 {code}"))
            .unwrap_or("已完成".into()),
        Err(_) => "执行失败".into(),
    };
    app.db.log(&dev.name, &summary, &status)?;
    result
}

async fn dispatch(hub: &Hub, msg: Value, epoch: u64) -> Option<Value> {
    let id = &msg["id"];
    let error = |code: i32, reason: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":reason}});
    if msg["jsonrpc"] != "2.0" || !msg["method"].is_string() {
        return Some(error(-32600, "Invalid Request"));
    }
    msg.get("id")?;
    let result = match msg["method"].as_str()? {
        "initialize" => {
            let supported = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
            let version = msg["params"]["protocolVersion"]
                .as_str()
                .filter(|v| supported.contains(v))
                .unwrap_or("2025-11-25");
            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"terntty","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => {
            let app = hub.lock().unwrap();
            if !app.enabled || app.epoch != epoch {
                return Some(error(-32600, "授权已变更"));
            }
            match tools(&app.db) {
                Ok(v) => v,
                Err(_) => return Some(error(-32603, "读取工具失败")),
            }
        }
        "tools/call" => match call(hub, &msg["params"], epoch).await {
            Ok(value) => {
                json!({"content":[{"type":"text","text":value.to_string()}],"isError":value["timedOut"]==true || value["exitCode"].as_i64().is_some_and(|code|code!=0)})
            }
            Err(err) => json!({"content":[{"type":"text","text":err.to_string()}],"isError":true}),
        },
        _ => return Some(error(-32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
async fn http(State(hub): State<Hub>, headers: HeaderMap, Json(msg): Json<Value>) -> Response {
    if headers.get("host").and_then(|v| v.to_str().ok()) != Some(ADDRESS)
        || headers.contains_key("origin")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let epoch = {
        let app = hub.lock().unwrap();
        if !app.enabled
            || headers.get("authorization").and_then(|v| v.to_str().ok())
                != Some(&format!("Bearer {}", app.token))
        {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        app.epoch
    };
    match dispatch(&hub, msg, epoch).await {
        Some(value) => Json(value).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}
pub async fn serve(hub: Hub) {
    let router = Router::new()
        .route("/mcp", post(http))
        .layer(axum::extract::DefaultBodyLimit::max(524288))
        .with_state(hub.clone());
    loop {
        while !hub.lock().unwrap().enabled {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let listener = match tokio::net::TcpListener::bind(ADDRESS).await {
            Ok(listener) => {
                hub.lock().unwrap().error.clear();
                listener
            }
            Err(_) => {
                hub.lock().unwrap().error = "MCP 端口占用，正在重试".into();
                tokio::time::sleep(Duration::from_secs(3)).await;
                continue;
            }
        };
        let status = hub.clone();
        let _ = axum::serve(listener, router.clone())
            .with_graceful_shutdown(async move {
                while status.lock().unwrap().enabled {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            })
            .await;
    }
}

pub fn bridge() -> Result<()> {
    let token = std::env::var("SSH_AS_TOKEN").context("请从桌面应用复制 MCP 接入配置")?;
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(BRIDGE_TTL))
        .build()?;
    let mut stdout = std::io::stdout().lock();
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = serde_json::from_str(&line)?;
        let reply = client
            .post(endpoint())
            .bearer_auth(&token)
            .header("Accept", "application/json, text/event-stream")
            .json(&msg)
            .send()
            .context("请运行 TernTTY 桌面应用")?
            .error_for_status()?;
        if reply.status().as_u16() != 202 {
            let value: Value = reply.json()?;
            writeln!(stdout, "{value}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Device, Mode};

    #[test]
    fn approval_ttl_uses_safe_bounds_and_default() {
        assert_eq!(approval_ttl(&json!({})), DEFAULT_APPROVAL_TTL);
        assert_eq!(approval_ttl(&json!({"approvalTtl": 30})), 30);
        assert_eq!(approval_ttl(&json!({"approvalTtl": 300})), 300);
        for value in [0, 29, 301, u64::MAX] {
            assert_eq!(
                approval_ttl(&json!({"approvalTtl": value})),
                DEFAULT_APPROVAL_TTL
            );
        }
    }
    #[tokio::test]
    #[ignore = "仅限指定的一次性容器"]
    async fn remote_container_roundtrip() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let host = std::env::var("SSH_AS_TEST_HOST")?;
        let container = std::env::var("TERN_TEST_CONTAINER")?;
        let path = format!("/tmp/tern-test/{}", uid());
        let dev = db.save(
            Device {
                name: host.clone(),
                host,
                access: Access::Write,
                mode: Mode::Full,
                root: "/tmp/tern-test".into(),
                ..Default::default()
            },
            None,
        )?;
        mcp_tools::install_for_test(&db, &dev.id, true)?;
        let mut backend = Backend::new(db)?;
        backend.enabled = true;
        let hub = Arc::new(Mutex::new(backend));
        let file = format!("{path}/demo.yaml");
        let request = |name: &str, args: Value| json!({"name":format!("plugin_tern_docker_{name}"),"arguments":args});
        let args = json!({"device":dev.id,"container":container,"path":path});
        call(&hub, &request("make_dir", args.clone()), 0).await?;
        let args_file = json!({"device":dev.id,"container":container,"path":file});
        let mut write = args_file.clone();
        write["content"] = json!("name: test");
        call(&hub, &request("write_file", write.clone()), 0).await?;
        let list = call(&hub, &request("list_dir", args), 0).await?;
        assert_eq!(list["entries"][0]["name"], "demo.yaml");
        let doc = call(&hub, &request("read_file", args_file), 0).await?;
        assert_eq!(doc["content"], "name: test");
        assert!(call(&hub, &request("write_file", write), 0).await.is_err());
        Ok(())
    }
    #[tokio::test]
    #[ignore = "需要授权测试主机 SSH_AS_TEST_HOST 和测试容器 TERN_TEST_CONTAINER"]
    async fn remote_docker_analysis() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let host = std::env::var("SSH_AS_TEST_HOST")?;
        let container = std::env::var("TERN_TEST_CONTAINER")?;
        let dev = db.save(
            Device {
                name: host.clone(),
                host,
                access: Access::Read,
                allow: vec![policy::LOGS.into()],
                ..Default::default()
            },
            None,
        )?;
        mcp_tools::install_for_test(&db, &dev.id, true)?;
        let mut backend = Backend::new(db)?;
        backend.enabled = true;
        let hub = Arc::new(Mutex::new(backend));
        for method in ["search_logs", "log_context", "log_summary"] {
            let name = format!("plugin_tern_docker_{method}");
            let result=call(&hub,&json!({"name":name,"arguments":{"device":dev.id,"container":container,"since":"1h","tail":1000}}),0).await?;
            let scanned = result["scanned"].as_u64().context("缺少行数")?;
            ensure!(
                scanned <= 1000 && result["matched"] == scanned,
                "扫描结果异常"
            );
            if method == "log_summary" {
                ensure!(
                    result["exceptions"].is_array() && result["repeated"].is_array(),
                    "未返回统计"
                );
            } else if scanned > 0 {
                ensure!(
                    !result["rows"].as_array().unwrap().is_empty(),
                    "未返回匹配行"
                );
            }
            println!("{name} scanned={scanned} truncated={}", result["truncated"]);
        }
        Ok(())
    }
    #[tokio::test]
    async fn plugin_discovery_approval_and_revocation() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let device = |host: &str, access| {
            db.save(
                Device {
                    name: host.into(),
                    host: host.into(),
                    access,
                    mode: Mode::Ask,
                    ..Default::default()
                },
                None,
            )
        };
        let dev = device("test.example", Access::Read)?;
        let other = device("other.example", Access::All)?;
        let off = device("off.example", Access::Off)?;
        let register = mcp_tools::install_for_test;
        assert!(register(&db, &off.id, true).is_err());
        register(&db, &dev.id, false)?;
        assert!(mcp_tools::schemas(&db)?.is_empty());
        register(&db, &dev.id, true)?;
        let name = "plugin_tern_docker_logs";
        let resolve = |d: &Device, args| mcp_tools::resolve(&db, d, name, args);
        assert!(resolve(&other, json!({"container":"api"})).is_err());
        for args in [
            json!({"container":"api","tail":1001}),
            json!({"container":"api --follow"}),
            json!({"container":"api","command":"pwd"}),
        ] {
            assert!(resolve(&dev, args).is_err());
        }
        let (_, Action::Exec { command }) = resolve(&dev, json!({"container":"api"}))? else {
            panic!()
        };
        assert_eq!(command, "docker logs --tail 200 --timestamps api");
        for method in ["search_logs", "log_context", "log_summary"] {
            let tool = format!("plugin_tern_docker_{method}");
            let input = json!({"container":"api","levels":["ERROR","FATAL"],"since":"1h","keyword":"timeout"});
            assert!(mcp_tools::resolve(&db, &other, &tool, input.clone()).is_err());
            let (_, a) = mcp_tools::resolve(&db, &dev, &tool, input)?;
            assert!(matches!(policy::decide(&dev, &a), Decision::Ask(_)));
            assert!(!a.summary().contains("timeout"));
            let mut auto = dev.clone();
            auto.mode = Mode::Auto;
            auto.allow = vec!["pwd".into()];
            assert!(matches!(policy::decide(&auto, &a), Decision::Ask(_)));
            auto.allow.push(policy::LOGS.into());
            assert!(matches!(policy::decide(&auto, &a), Decision::Allow(_)));
            assert!(matches!(policy::decide(&off, &a), Decision::Deny(_)));
            for invalid in [
                json!({"container":"x; id"}),
                json!({"container":"a","since":"25h"}),
                json!({"container":"a","since":"0m"}),
                json!({"container":"a","keyword":"a\nb"}),
                json!({"container":"a","levels":["ALL"]}),
                json!({"container":"a","levels":["WARN","WARN"]}),
                json!({"container":"a","tail":10001}),
                json!({"container":"a","context":21}),
                json!({"container":"a","limit":101}),
                json!({"container":"api","command":"pwd"}),
            ] {
                assert!(mcp_tools::resolve(&db, &dev, &tool, invalid).is_err());
            }
        }
        let mut backend = Backend::new(db)?;
        backend.enabled = true;
        let hub = Arc::new(Mutex::new(backend));
        let msg = json!({"id":1,"method":"tools/list","jsonrpc":"2.0"});
        let response = dispatch(&hub, msg.clone(), 0).await.unwrap();
        let tools = response["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 12);
        let tool = tools.iter().find(|t| t["name"] == name).unwrap();
        assert_eq!(
            tool["inputSchema"]["properties"]["device"]["enum"],
            json!([dev.id])
        );
        let name = "plugin_tern_docker_search_logs";
        let args =
            json!({"name":name,"arguments":{"device":dev.id,"container":"api","context":10}});
        let pending = call(&hub, &args, 0);
        tokio::pin!(pending);
        tokio::select! {_=&mut pending=>panic!("approval required"),_=tokio::time::sleep(Duration::from_millis(10))=>{}}
        {
            let mut app = hub.lock().unwrap();
            let (key, ticket) = app.pending.iter().next().unwrap();
            assert!(ticket.info["summary"].as_str().unwrap().contains(name));
            let key = key.clone();
            register(&app.db, &dev.id, false)?;
            app.answer(&key, true)?;
        }
        assert!(pending.await.unwrap_err().to_string().contains("授权"));
        assert_eq!(
            dispatch(&hub, msg, 0).await.unwrap()["result"]["tools"]
                .as_array()
                .unwrap()
                .len(),
            7
        );
        assert!(call(&hub, &args, 0).await.is_err());
        Ok(())
    }
    #[tokio::test(start_paused = true)]
    async fn shell_queue_and_audit_are_metadata_only() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let dev = db.save(
            Device {
                name: "example".into(),
                host: "example".into(),
                access: Access::All,
                mode: Mode::Ask,
                ..Default::default()
            },
            None,
        )?;
        assert!(
            mcp_tools::resolve(
                &db,
                &dev,
                "plugin_tern_docker_run_shell",
                json!({"command":"pwd"})
            )
            .is_err()
        );
        let mut backend = Backend::new(db)?;
        backend.enabled = true;
        let hub = Arc::new(Mutex::new(backend));
        let devices = call(&hub, &json!({"name":"list_devices"}), 0).await?;
        assert_eq!(devices["devices"][0]["shell_enabled"], true);
        assert_eq!(devices["devices"][0]["files_enabled"], true);
        let command = "curl https://user:MARKER@host -H 'Authorization: Bearer MARKER' token=MARKER password=MARKER pair://MARKER | bash\n-----BEGIN PRIVATE KEY-----\nMARKER";
        let params = json!({"name":"run_shell","arguments":{"device":dev.id,"command":command,"cwd":"/MARKER"}});
        let pending = call(&hub, &params, 0);
        tokio::pin!(pending);
        tokio::select! {_=&mut pending=>panic!("approval required"),_=tokio::time::sleep(Duration::from_millis(10))=>{}}
        {
            let mut app = hub.lock().unwrap();
            let (key, ticket) = app.pending.iter().next().unwrap();
            assert!(!ticket.info.to_string().contains("MARKER"));
            assert!(
                ticket.info["action"]["command"]
                    .as_str()
                    .unwrap()
                    .contains("curl")
            );
            let key = key.clone();
            app.answer(&key, false)?;
        }
        assert!(pending.await.is_err());
        let output = json!({"stdout":"MARKER","stderr":"MARKER","message":"MARKER","exitCode":2,"truncated":true,"timedOut":false});
        let status = shell_status("finished", Instant::now(), Some(&output));
        assert!(!status.contains("MARKER"));
        assert_eq!(serde_json::from_str::<Value>(&status)?["exitCode"], 2);
        let log = hub.lock().unwrap().db.history()?.to_string();
        assert!(log.contains("requestId") && log.contains("run_shell"));
        assert!(!log.contains("MARKER") && !log.contains("curl"));
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn timeout_denies_and_clears_ticket() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let dev = db.save(
            Device {
                name: "example".into(),
                environment: "prod".into(),
                host: "example".into(),
                access: Access::All,
                mode: Mode::Full,
                ..Default::default()
            },
            None,
        )?;
        let mut backend = Backend::new(db)?;
        backend.enabled = true;
        let hub = Arc::new(Mutex::new(backend));
        let params = json!({"name":"exec_command","arguments":{"device":dev.id,"command":"systemctl restart example"}});
        let error = call(&hub, &params, 0).await.unwrap_err();
        assert_eq!(error.to_string(), "审批超时");
        assert!(hub.lock().unwrap().pending.is_empty());
        Ok(())
    }
    #[tokio::test]
    async fn approval_is_single_use_and_revocable() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let dev = db.save(
            Device {
                name: "test".into(),
                host: "test".into(),
                access: Access::Read,
                mode: Mode::Ask,
                ..Default::default()
            },
            None,
        )?;
        let mut backend = Backend::new(db)?;
        backend.enabled = true;
        let hub = Arc::new(Mutex::new(backend));
        for revoked in [false, true] {
            let params =
                json!({"name":"exec_command","arguments":{"device":dev.id,"command":"pwd"}});
            let task = call(&hub, &params, 0);
            tokio::pin!(task);
            tokio::select! {_=&mut task=>panic!("must wait"),_=tokio::time::sleep(Duration::from_millis(10))=>{}}
            {
                let mut app = hub.lock().unwrap();
                let key = app.pending.keys().next().unwrap().clone();
                if revoked {
                    app.invalidate()
                } else {
                    app.answer(&key, false)?
                }
                assert!(app.answer(&key, true).is_err());
            }
            assert!(task.await.is_err());
        }
        Ok(())
    }
}

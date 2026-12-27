//! The host owns data access. A tool gets a copy of one request, with no host imports.
use crate::{Device, Hub, IpcResult, Sessions, Store, err, providers, store::uid};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use ring::{
    digest::{SHA256, digest},
    signature::{ED25519, UnparsedPublicKey},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    sync::Mutex,
    time::Duration,
};
use tauri::State;
use wasmi::{Config, EnforcedLimits, Engine, Linker, Module, StoreLimitsBuilder};

#[path = "docker_follow.rs"]
pub mod live;
#[path = "plugin_mcp.rs"]
pub mod mcp_tools;
#[path = "resources.rs"]
pub mod resources;

pub const MAX_BYTES: usize = 1100 * 1024;
const PREFIX: &str = "tool:";
const OFFICIAL: &str = include_str!("release.pub");
const EVENTS: &str = "events.read";
const CLAM: &str = "files.clamav";
const DOCKER: &str = "docker.containers";
const COUNT: &str = "sessions.count";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    key: String,
    signature: String,
    payload: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    manifest: Manifest,
    wasm: String,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    api: u8,
    kind: String,
    id: String,
    name: String,
    description: String,
    action: String,
    author: String,
    version: String,
    capability: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    presentation: Option<Presentation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace: Option<resources::Capabilities>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    mcp: Vec<mcp_tools::Declaration>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Presentation {
    Panel,
    Window,
}
struct Package {
    meta: Manifest,
    key: String,
    bytes: Vec<u8>,
}
fn hex(bytes: &[u8]) -> String {
    digest(&SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn label(s: &str, max: usize) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= max
        && !s.chars().any(|c| {
            c.is_control() || matches!(c,'<'|'>'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
}
fn valid_id(id: &str) -> bool {
    let parts: Vec<_> = id.split('.').collect();
    parts.len() == 2
        && parts.iter().all(|s| {
            (1..=31).contains(&s.len())
                && s.as_bytes()[0].is_ascii_lowercase()
                && s.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}
fn valid_version(ver: &str) -> Result<semver::Version> {
    let v = semver::Version::parse(ver)?;
    ensure!(
        v.pre.is_empty()
            && v.build.is_empty()
            && v.major <= 999999
            && v.minor <= 999999
            && v.patch <= 999999,
        "请输入三段式正式版本号"
    );
    Ok(v)
}
impl Package {
    fn parse(text: &str) -> Result<Self> {
        ensure!(text.len() <= MAX_BYTES, "插件包超过限制");
        let env: Envelope = serde_json::from_str(text).context("插件包结构错误")?;
        let public = STANDARD.decode(&env.key)?;
        UnparsedPublicKey::new(&ED25519, &public)
            .verify(env.payload.as_bytes(), &STANDARD.decode(&env.signature)?)
            .map_err(|_| anyhow::anyhow!("插件签名不匹配"))?;
        let Payload { manifest: m, wasm } = serde_json::from_str(&env.payload)?;
        ensure!(
            m.kind == "tool" && m.api == 1 && valid_id(&m.id),
            "插件类型、标识符或 API 版本不支持"
        );
        ensure!(
            !m.id.starts_with("tern.") || env.key == OFFICIAL.trim(),
            "发布者不能使用保留的标识符"
        );
        ensure!(
            matches!(m.capability.as_str(), EVENTS | CLAM | COUNT | DOCKER),
            "插件请求了不支持的权限"
        );
        ensure!(
            label(&m.name, 32)
                && label(&m.action, 12)
                && label(&m.author, 42)
                && label(&m.description, 160),
            "插件描述格式无效"
        );
        if let Some(w) = &m.workspace {
            ensure!(
                m.capability == DOCKER
                    && matches!(m.presentation, Some(Presentation::Panel))
                    && (w.files || w.terminal),
                "无效的工作区声明"
            );
        }
        ensure!(
            m.workspace.as_ref().is_some_and(|w| w.files)
                || !m.mcp.iter().any(mcp_tools::Declaration::file),
            "未声明文件能力"
        );
        mcp_tools::validate(&m.capability, &m.mcp)?;
        valid_version(&m.version)?;
        let bytes = STANDARD.decode(wasm)?;
        ensure!(bytes.len() <= 768 * 1024, "模块过大");
        Ok(Self {
            meta: m,
            key: env.key,
            bytes,
        })
    }
    fn info(&self) -> Value {
        let mut v = json!(self.meta);
        v["official"] = json!(self.key == OFFICIAL.trim());
        v["fingerprint"] = json!(hex(&STANDARD.decode(&self.key).expect("validated key")));
        v
    }
    fn check_update(&self, next: &Package) -> Result<()> {
        ensure!(
            self.meta.id == next.meta.id && self.key == next.key,
            "同一插件的发布密钥不一致"
        );
        ensure!(
            valid_version(&next.meta.version)? > valid_version(&self.meta.version)?,
            "需要安装更高版本"
        );
        Ok(())
    }
    fn execute(&self, input: Option<Value>) -> Result<Value> {
        let mut config = Config::default();
        config
            .consume_fuel(true)
            .allow_start_fn(false)
            .set_max_recursion_depth(128)
            .enforced_limits(EnforcedLimits::strict());
        let engine = Engine::new(&config);
        let module = Module::new(&engine, &self.bytes).context("Wasm 模块无效或超过限制")?;
        ensure!(
            module.imports().next().is_none(),
            "不允许导入系统或宿主接口"
        );
        let limits = StoreLimitsBuilder::new()
            .memory_size(32 * 1024 * 1024)
            .tables(1)
            .table_elements(8192)
            .memories(1)
            .instances(1)
            .build();
        let mut store = wasmi::Store::new(&engine, limits);
        store.limiter(|s| s);
        store.set_fuel(300_000_000)?;
        let instance = Linker::new(&engine).instantiate_and_start(&mut store, &module)?;
        let memory = instance
            .get_memory(&store, "memory")
            .context("缺少 memory")?;
        let alloc = instance.get_typed_func::<u32, u32>(&store, "tern_alloc")?;
        let run = instance.get_typed_func::<(u32, u32), u64>(&store, "tern_run")?;
        let Some(input) = input else {
            return Ok(Value::Null);
        };
        let data = serde_json::to_vec(&input)?;
        ensure!(data.len() <= 3 * 1024 * 1024, "输入数据超过限制");
        let len = data.len() as u32;
        let ptr = alloc.call(&mut store, len)?;
        memory.write(&mut store, ptr as usize, &data)?;
        let result = run
            .call(&mut store, (ptr, len))
            .context("插件执行中断或运算量超限")?;
        let size = result as u32 as usize;
        ensure!(size <= 65536, "插件输出超过 64 KiB");
        let mut out = vec![0; size];
        memory.read(&store, (result >> 32) as usize, &mut out)?;
        validate_view(serde_json::from_slice(&out)?)
    }
}

fn rows(value: &Value) -> bool {
    value.is_null()
        || value.as_array().is_some_and(|list| {
            list.len() <= 64
                && list.iter().all(|row| {
                    row.as_array().is_some_and(|r| {
                        r.len() == 2 && r[0].is_string() && (r[1].is_string() || r[1].is_u64())
                    })
                })
        })
}
fn validate_view(v: Value) -> Result<Value> {
    if let Some(error) = v["error"].as_str() {
        bail!("{}", error.chars().take(200).collect::<String>())
    }
    ensure!(
        v["headline"].as_str().is_some_and(|s| label(s, 96)) && rows(&v["rows"]),
        "插件视图无效"
    );
    for k in ["alerts", "notes", "details", "coverage"] {
        if v[k].is_null() {
            continue;
        }
        let items = v[k].as_array().context("插件输出字段类型错误")?;
        ensure!(items.len() <= 64, "插件输出项过多");
        for i in items {
            ensure!(
                match k {
                    "alerts" =>
                        i["title"].is_string()
                            && i["source"].is_string()
                            && i["detail"].is_string()
                            && i["at"].as_u64().is_some_and(|n| n <= 4102444800)
                            && (i["ip"].is_null() || i["ip"].is_string()),
                    "details" =>
                        i["title"].is_string() && i["text"].is_string() && rows(&i["rows"]),
                    _ => i.is_string(),
                },
                "插件返回内容不符合 API"
            );
        }
    }
    Ok(v)
}
#[derive(Serialize, Deserialize)]
struct Installed {
    text: String,
    enabled: bool,
    scopes: HashMap<String, String>,
    #[serde(default)]
    mcp_scopes: HashSet<String>,
    #[serde(default)]
    terminal_scopes: HashSet<String>,
    revision: String,
}
fn binding(dev: &Device) -> String {
    hex(json!([
        dev.id, dev.host, dev.port, dev.user, dev.auth, dev.key, dev.jump
    ])
    .to_string()
    .as_bytes())
}
fn grants(db: &Store, cap: &str, ids: &[String]) -> Result<HashMap<String, String>> {
    let mut map = HashMap::new();
    for id in ids {
        let fingerprint = match id.as_str() {
            "window" if cap == COUNT => String::new(),
            "local" if cap == EVENTS => String::new(),
            _ if cap != COUNT => binding(&db.device(id)?.0),
            _ => bail!("权限范围与插件不匹配"),
        };
        map.insert(id.clone(), fingerprint);
    }
    Ok(map)
}
fn load(db: &Store, id: &str) -> Result<Option<Installed>> {
    ensure!(valid_id(id), "无效插件 ID");
    db.get(&format!("{PREFIX}{id}"))?
        .map(|s| Ok(serde_json::from_str(&s)?))
        .transpose()
}
pub fn clear_device_scopes(db: &Store) -> Result<()> {
    let mut stmt = db
        .db
        .prepare("SELECT key,value FROM settings WHERE key LIKE 'tool:%'")?;
    let records = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (key, data) in records {
        // Unreadable installations cannot authorize a device.
        let Ok(mut item) = serde_json::from_str::<Installed>(&data) else {
            continue;
        };
        let is_local = |scope: &String, binding: &String| {
            binding.is_empty() && matches!(scope.as_str(), "local" | "window")
        };
        if item.mcp_scopes.is_empty()
            && item.terminal_scopes.is_empty()
            && item
                .scopes
                .iter()
                .all(|(scope, binding)| is_local(scope, binding))
        {
            continue;
        }
        item.scopes
            .retain(|scope, binding| is_local(scope, binding));
        item.mcp_scopes.clear();
        item.terminal_scopes.clear();
        item.revision = uid();
        db.db.execute(
            "UPDATE settings SET value=? WHERE key=?",
            [serde_json::to_string(&item)?, key],
        )?;
    }
    Ok(())
}
pub fn list(db: &Store) -> Result<Vec<Value>> {
    let mut stmt = db
        .db
        .prepare("SELECT key,value FROM settings WHERE key LIKE 'tool:%' ORDER BY rowid")?;
    let mut items = vec![];
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
        let (key, data) = row?;
        let Some(id) = key.strip_prefix(PREFIX) else {
            continue;
        };
        let parsed = (|| -> Result<Value> {
            let item: Installed = serde_json::from_str(&data)?;
            let pkg = Package::parse(&item.text)?;
            ensure!(pkg.meta.id == id, "标识符不一致");
            let mut info = pkg.info();
            let ids: Vec<_> = item
                .scopes
                .iter()
                .filter(|(key, hash)| {
                    if matches!(key.as_str(), "local" | "window") {
                        return true;
                    }
                    db.device(key).is_ok_and(|(dev, _)| binding(&dev) == **hash)
                })
                .map(|(key, _)| key)
                .collect();
            info["enabled"] = json!(item.enabled && !ids.is_empty());
            info["mcpScopes"] = json!(
                ids.iter()
                    .filter(|id| item.mcp_scopes.contains(**id))
                    .collect::<Vec<_>>()
            );
            info["terminalScopes"] = json!(
                ids.iter()
                    .filter(|id| item.terminal_scopes.contains(**id)
                        && db
                            .device(id)
                            .is_ok_and(|(d, _)| d.ui_access == crate::store::UiAccess::All))
                    .collect::<Vec<_>>()
            );
            info["scopes"] = json!(ids);
            info["revision"] = json!(item.revision);
            Ok(info)
        })();
        if valid_id(id) {
            items.push(parsed.unwrap_or_else(|_|json!({"id":id,"name":id,"kind":"tool","broken":true,"enabled":false,"scopes":[]})))
        }
    }
    Ok(items)
}
#[tauri::command]
pub fn plugin_info(text: String) -> IpcResult<Value> {
    Package::parse(&text).map(|p| p.info()).map_err(err)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    op: String,
    id: String,
    revision: Option<String>,
    text: Option<String>,
    #[serde(default)]
    scopes: Vec<String>,
    #[serde(default, rename = "mcpScopes")]
    mcp_scopes: HashSet<String>,
    #[serde(default, rename = "terminalScopes")]
    terminal_scopes: HashSet<String>,
}
fn change(db: &Store, c: Change, package: Option<Package>) -> Result<Vec<Value>> {
    let key = format!("{PREFIX}{}", c.id);
    if c.op == "remove" {
        ensure!(valid_id(&c.id), "插件 ID 无效");
        db.db.execute("DELETE FROM settings WHERE key=?", [key])?;
    } else {
        let old = load(db, &c.id)?;
        ensure!(
            old.as_ref().map(|v| &v.revision) == c.revision.as_ref(),
            "插件状态已更改，请刷新"
        );
        let mut item = match c.op.as_str() {
            "install" => {
                let pkg = package.context("缺少插件包")?;
                ensure!(pkg.meta.id == c.id, "插件 ID 不匹配");
                if let Some(record) = old {
                    Package::parse(&record.text)?.check_update(&pkg)?
                } else {
                    ensure!(list(db)?.len() < 24, "最多安装 24 个功能插件")
                }
                Installed {
                    text: c.text.context("缺少插件包")?,
                    enabled: true,
                    scopes: grants(db, &pkg.meta.capability, &c.scopes)?,
                    terminal_scopes: HashSet::new(),
                    mcp_scopes: HashSet::new(),
                    revision: uid(),
                }
            }
            "disable" | "enable" => {
                let mut item = old.context("插件尚未安装")?;
                let pkg = Package::parse(&item.text)?;
                item.enabled = c.op == "enable";
                item.scopes = if item.enabled {
                    grants(db, &pkg.meta.capability, &c.scopes)?
                } else {
                    HashMap::new()
                };
                item.revision = uid();
                item
            }
            _ => bail!("未知操作"),
        };
        if item.scopes.is_empty() {
            item.enabled = false
        }
        if !c.mcp_scopes.is_empty() {
            ensure!(
                item.enabled && !Package::parse(&item.text)?.meta.mcp.is_empty(),
                "插件未声明 MCP 工具"
            );
            for id in &c.mcp_scopes {
                ensure!(
                    item.scopes.contains_key(id)
                        && db.device(id)?.0.access != crate::store::Access::Off,
                    "请先为该设备启用 MCP 并授权插件"
                );
            }
        }
        if !c.terminal_scopes.is_empty() {
            ensure!(
                item.enabled
                    && Package::parse(&item.text)?
                        .meta
                        .workspace
                        .is_some_and(|w| w.terminal),
                "插件未声明容器终端"
            );
            for id in &c.terminal_scopes {
                ensure!(
                    item.scopes.contains_key(id)
                        && db.device(id)?.0.ui_access == crate::store::UiAccess::All,
                    "容器终端需要设备页面手动权限为「全部」"
                );
            }
        }
        item.terminal_scopes = c.terminal_scopes;
        item.mcp_scopes = c.mcp_scopes;
        db.put(&key, &serde_json::to_string(&item)?)?;
        if !item.mcp_scopes.is_empty() {
            let _ = db.log(
                &c.id,
                "插件 MCP 授权",
                &format!("{} 台设备", item.mcp_scopes.len()),
            );
        }
    }
    let action = match c.op.as_str() {
        "install" if c.revision.is_some() => "更新",
        "install" => "安装",
        "disable" => "停用",
        "remove" => "卸载",
        _ => "修改授权",
    };
    let _ = db.log(&c.id, "插件管理", action);
    list(db)
}
#[tauri::command]
pub async fn plugin_manage(
    app: tauri::AppHandle,
    hub: State<'_, Hub>,
    change_set: Change,
) -> IpcResult<Vec<Value>> {
    let c = change_set;
    let package = if c.op == "install" {
        let pkg = Package::parse(c.text.as_deref().unwrap_or_default()).map_err(err)?;
        Some(
            tokio::task::spawn_blocking(move || -> Result<_> {
                pkg.execute(None)?;
                Ok(pkg)
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(err)?,
        )
    } else {
        None
    };
    let id = c.id.clone();
    let result = {
        let mut backend = hub.lock().unwrap();
        let tx = backend
            .db
            .db
            .unchecked_transaction()
            .map_err(anyhow::Error::from)
            .map_err(err)?;
        let result = change(&backend.db, c, package).map_err(err)?;
        tx.commit().map_err(anyhow::Error::from).map_err(err)?;
        backend.invalidate();
        result
    };
    crate::plugin_windows::plugin_changed(&app, &id);
    Ok(result)
}

#[derive(Default)]
pub struct Jobs(Mutex<HashSet<(String, String)>>);
struct Lease<'a>(&'a Jobs, (String, String));
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        self.0.0.lock().unwrap().remove(&self.1);
    }
}
fn acquire<'a>(jobs: &'a Jobs, id: &str, device: &str) -> Result<Lease<'a>> {
    let mut set = jobs.0.lock().unwrap();
    let key = (id.to_owned(), device.to_owned());
    ensure!(
        set.len() < 4 && set.insert(key.clone()),
        "插件正在运行或任务过多，请稍后再试"
    );
    Ok(Lease(jobs, key))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    plugin: String,
    revision: String,
    id: Option<String>,
    hours: u32,
    path: Option<String>,
    total: Option<usize>,
    docker: Option<crate::docker::Operation>,
}
pub fn window_info(
    db: &Store,
    plugin: &str,
    revision: &str,
    target: Option<&Device>,
) -> Result<Value> {
    let (package, key) = authorized_package(db, plugin, revision, target)?;
    let mut info = package.info();
    info["revision"] = json!(revision);
    info["scope"] = json!(key);
    Ok(info)
}
fn authorize(db: &Store, r: &Request, target: Option<&Device>) -> Result<(Package, String)> {
    let (pkg, key) = authorized_package(db, &r.plugin, &r.revision, target)?;
    let cap = pkg.meta.capability.as_str();
    ensure!(matches!(r.hours, 1 | 24), "请求无效");
    ensure!(r.path.is_none() || cap == CLAM, "插件无文件扫描权限");
    ensure!((cap == DOCKER) == r.docker.is_some(), "插件权限不匹配");
    Ok((pkg, key))
}
fn authorized_package(
    db: &Store,
    plugin: &str,
    revision: &str,
    target: Option<&Device>,
) -> Result<(Package, String)> {
    let item = load(db, plugin)?.context("插件未安装")?;
    ensure!(
        item.enabled && item.revision == revision,
        "插件已停用或权限已改变"
    );
    let pkg = Package::parse(&item.text)?;
    ensure!(pkg.meta.id == plugin, "请求无效");
    let (key, hash) = match (pkg.meta.capability.as_str(), target) {
        (EVENTS, None) => ("local", String::new()),
        (COUNT, None) => ("window", String::new()),
        (EVENTS | CLAM | DOCKER, Some(dev)) => {
            let expected = binding(&db.device(&dev.id)?.0);
            ensure!(expected == binding(dev), "设备已更改，请重新连接并授权");
            (dev.id.as_str(), expected)
        }
        _ => bail!("插件不支持该目标"),
    };
    ensure!(item.scopes.get(key) == Some(&hash), "此目标没有授权");
    Ok((pkg, key.to_string()))
}
#[tauri::command]
pub async fn run_plugin(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    hub: State<'_, Hub>,
    sessions: State<'_, Sessions>,
    jobs: State<'_, Jobs>,
    request: Request,
) -> IpcResult<Value> {
    if window.label() != "main" {
        use tauri::Manager;
        app.state::<crate::plugin_windows::Windows>()
            .check(
                window.label(),
                &request.plugin,
                &request.revision,
                request.id.as_deref(),
            )
            .map_err(err)?;
    }
    let plugin = request.plugin.clone();
    let action = if let Some(op) = &request.docker {
        op.title()
    } else if request.path.is_some() {
        "确认后扫描"
    } else {
        "插件执行"
    };
    let audit_device = request.docker.as_ref().and_then(|_| {
        sessions
            .lock()
            .ok()?
            .get(request.id.as_ref()?)?
            .workspace
            .target
            .as_ref()
            .map(|t| t.0.name.clone())
    });
    let action = match request.docker.as_ref().and_then(|op| op.write()) {
        Some((_, id)) if id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit()) => {
            format!("{action} · {}", &id[..12])
        }
        _ => action.to_owned(),
    };
    let result = run_inner(
        &app,
        &hub,
        &sessions,
        &jobs,
        request,
        window.label() != "main",
    )
    .await;
    if valid_id(&plugin) {
        let _ = hub.lock().unwrap().db.log(
            audit_device.as_deref().unwrap_or(&plugin),
            &action,
            if result.is_ok() {
                "完成"
            } else {
                "失败或取消"
            },
        );
    }
    result.map_err(err)
}
async fn run_inner(
    app: &tauri::AppHandle,
    hub: &Hub,
    sessions: &Sessions,
    jobs: &Jobs,
    r: Request,
    detached: bool,
) -> Result<Value> {
    let target = if let Some(id) = &r.id {
        Some(
            sessions
                .lock()
                .unwrap()
                .get(id)
                .and_then(|s| s.workspace.target.clone())
                .context("请先连接 SSH 设备")?,
        )
    } else {
        None
    };
    let (pkg, scope) = authorize(&hub.lock().unwrap().db, &r, target.as_ref().map(|t| &t.0))?;
    let _lease = acquire(jobs, &r.plugin, &scope)?;
    let cap = pkg.meta.capability.clone();
    let validate_docker = || -> Result<()> {
        let Some(op) = &r.docker else { return Ok(()) };
        let dev = &target.as_ref().context("请连接 SSH 设备")?.0;
        let db = &hub.lock().unwrap().db;
        let current = db.device(&dev.id)?.0;
        ensure!(binding(&current) == binding(dev), "设备已更改");
        op.check(&current.ui_access)
    };
    validate_docker()?;
    if let (Some(op), Some((dev, _))) = (&r.docker, &target) {
        op.confirm(app, dev).await?;
    }
    let collect = async {
        match (cap.as_str(), &target) {
            (DOCKER, Some((dev, secret))) => {
                crate::docker::collect(dev, secret, r.docker.as_ref().context("无效的容器操作")?)
                    .await
            }
            (EVENTS, None) => providers::local(r.hours).await,
            (EVENTS, Some((dev, secret))) => providers::remote(dev, secret, r.hours).await,
            (CLAM, Some((dev, secret))) => match &r.path {
                Some(path) => providers::scan(dev, secret, path).await,
                None => providers::probe(dev, secret).await,
            },
            (COUNT, None) => Ok(
                json!({"total":r.total.unwrap_or_default(),"online":sessions.lock().unwrap().len()}),
            ),
            _ => bail!("目标或权限无效"),
        }
    };
    let valid = || -> Result<()> {
        validate_docker()?;
        if let Some(id) = &r.id {
            ensure!(sessions.lock().unwrap().contains_key(id), "SSH 会话已断开")
        }
        let db = &hub.lock().unwrap().db;
        let item = load(db, &r.plugin)?.context("插件已卸载")?;
        ensure!(item.enabled && item.revision == r.revision, "权限已撤销");
        if let Some((dev, _)) = &target {
            ensure!(
                binding(dev) == binding(&db.device(&dev.id)?.0),
                "设备已更改"
            )
        }
        Ok(())
    };
    valid()?;
    tokio::pin!(collect);
    let input = loop {
        tokio::select! {
            out=&mut collect=>break out?,
            _=tokio::time::sleep(Duration::from_millis(500))=>valid()?,
        }
    };
    valid()?;
    if cap == DOCKER {
        // Only the signed module's summary is rendered. IDs and logs come from the host.
        if input["containers"].is_null() {
            return Ok(input);
        }
        let copy = input.clone();
        let view = tokio::task::spawn_blocking(move || pkg.execute(Some(copy))).await??;
        valid()?;
        return Ok(json!({"summary":view,"containers":input["containers"]}));
    }
    let result = tokio::task::spawn_blocking(move || pkg.execute(Some(input))).await?;
    valid()?;
    if let Ok(view) = &result
        && view["alerts"]
            .as_array()
            .is_some_and(|alerts| !alerts.is_empty())
        && detached
    {
        use tauri::Emitter;
        let _ = app.emit_to(
            "main",
            "plugin-alerts",
            json!({"plugin":r.plugin,
          "revision":r.revision,"id":r.id,"scope":scope,"alerts":view["alerts"]}),
        );
    }
    result
}

fn catalog_file(name: &str) -> bool {
    name.len() <= 96
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        && (name.ends_with(".tern") || name.ends_with(".json"))
        && name != "index.json"
}
fn local_catalog(dir: &std::path::Path) -> Result<Vec<String>> {
    let mut result = vec![];
    if !dir.is_dir() {
        return Ok(result);
    }
    for file in std::fs::read_dir(dir)?.flatten() {
        if result.len() >= 24 {
            break;
        }
        if !file.file_type().is_ok_and(|t| t.is_file())
            || !catalog_file(&file.file_name().to_string_lossy())
        {
            continue;
        }
        let mut content = String::new();
        if let Ok(input) = std::fs::File::open(file.path())
            && input
                .take(MAX_BYTES as u64 + 1)
                .read_to_string(&mut content)
                .is_ok()
            && content.len() <= MAX_BYTES
        {
            result.push(content);
        }
    }
    Ok(result)
}
fn github_base(repo: &str) -> Result<String> {
    let parts: Vec<_> = repo.split('/').collect();
    ensure!(
        parts.len() == 2
            && parts.iter().all(|s| (1..=100).contains(&s.len())
                && !s.starts_with('.')
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))),
        "请输入 GitHub 的 owner/repo"
    );
    Ok(format!(
        "https://raw.githubusercontent.com/{repo}/main/extensions"
    ))
}
async fn web_catalog(repo: &str) -> Result<Vec<String>> {
    let root = github_base(repo)?;
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12))
        .build()?;
    let fetch = |file: String, max: usize| {
        let url = format!("{root}/{file}");
        let client = http.clone();
        async move {
            let mut resp = client.get(url).send().await?.error_for_status()?;
            ensure!(resp.status().is_success(), "插件源返回了重定向");
            let mut data = vec![];
            while let Some(chunk) = resp.chunk().await? {
                ensure!(data.len() + chunk.len() <= max, "插件源数据过大");
                data.extend_from_slice(&chunk);
            }
            Ok::<String, anyhow::Error>(String::from_utf8(data)?)
        }
    };
    let index: Value = serde_json::from_str(
        fetch("index.json".into(), 32768)
            .await?
            .trim_start_matches('\u{feff}'),
    )?;
    let entries = index["entries"].as_array().context("缺少 entries")?;
    ensure!(
        index["api"] == 1 && entries.len() <= 24,
        "不支持的插件源格式或包数量超过 24"
    );
    let mut packages = vec![];
    let app_version = semver::Version::parse(env!("CARGO_PKG_VERSION"))?;
    let bundled = if repo == "Xiao-Yang6666/TernTTY-Plugins" {
        local_catalog(&extension_dir()?)?
    } else {
        vec![]
    };
    let known: HashMap<_, _> = bundled
        .iter()
        .map(|pack| (hex(pack.as_bytes()), pack))
        .collect();
    for entry in entries {
        let name = entry["file"].as_str().context("缺少文件名")?;
        ensure!(catalog_file(name), "不支持的插件文件名");
        if let Some(minimum) = entry["minApp"].as_str()
            && semver::Version::parse(minimum)? > app_version
        {
            continue;
        }
        if let Some(hash) = entry["sha256"].as_str()
            && let Some(local) = known.get(hash)
        {
            packages.push((*local).clone());
            continue;
        }
        let text = fetch(name.to_owned(), MAX_BYTES).await?;
        ensure!(
            entry["sha256"] == hex(text.as_bytes()),
            "插件与目录摘要不符"
        );
        packages.push(text);
    }
    Ok(packages)
}
#[tauri::command]
pub async fn plugin_catalog(repo: Option<String>) -> IpcResult<Vec<String>> {
    if let Some(repo) = repo {
        return tokio::time::timeout(Duration::from_secs(45), web_catalog(&repo))
            .await
            .map_err(|_| "加载插件源超时".to_string())?
            .map_err(err);
    }
    extension_dir()
        .and_then(|dir| local_catalog(&dir))
        .map_err(err)
}
fn extension_dir() -> Result<std::path::PathBuf> {
    let exe = std::env::current_exe()?;
    let dir = exe.parent().context("程序目录不可用")?.join("extensions");
    #[cfg(target_os = "macos")]
    if !dir.exists() {
        return Ok(exe
            .parent()
            .and_then(|p| p.parent())
            .context("应用资源目录不可用")?
            .join("Resources/extensions"));
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(name: &str) -> Result<String> {
        Ok(std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("extensions")
                .join(format!("{name}.tern")),
        )?)
    }
    #[test]
    fn signed_community_upgrade_and_scope_reset() -> Result<()> {
        use ring::signature::{Ed25519KeyPair, KeyPair};
        let dir = tempfile::tempdir()?;
        let db = Store::open(&dir.path().join("test.sqlite"))?;
        let key = Ed25519KeyPair::from_seed_unchecked(&[11; 32]).unwrap();
        let sign = |name: &str, version: &str, cap: &str| -> Result<String> {
            let source: Envelope = serde_json::from_str(&sample("overview")?)?;
            let mut payload: Value = serde_json::from_str(&source.payload)?;
            payload["manifest"]["id"] = json!(name);
            payload["manifest"]["version"] = json!(version);
            payload["manifest"]["capability"] = json!(cap);
            let payload = payload.to_string();
            Ok(json!({"signature":STANDARD.encode(key.sign(payload.as_bytes())),"key":STANDARD.encode(key.public_key()),"payload":payload}).to_string())
        };
        let id = "demo.stats";
        assert!(Package::parse(&sign("tern.logs", "1.0.0", COUNT)?).is_err());
        assert!(Package::parse(&sign(id, "1.0.0", "unknown")?).is_err());
        let first = sign(id, "1.0.0", COUNT)?;
        let pkg = Package::parse(&first)?;
        assert_eq!(pkg.info()["official"], false);
        assert_eq!(
            pkg.execute(Some(json!({"online":1,"total":2})))?["rows"][1][1],
            "50%"
        );
        let before = change(
            &db,
            Change {
                terminal_scopes: HashSet::new(),
                mcp_scopes: HashSet::new(),
                op: "install".into(),
                id: id.into(),
                text: Some(first),
                revision: None,
                scopes: vec!["window".into()],
            },
            Some(pkg),
        )?;
        let second = sign(id, "1.1.0", COUNT)?;
        let after = change(
            &db,
            Change {
                terminal_scopes: HashSet::new(),
                mcp_scopes: HashSet::new(),
                op: "install".into(),
                id: id.into(),
                text: Some(second.clone()),
                revision: Some(before[0]["revision"].as_str().unwrap().into()),
                scopes: vec![],
            },
            Some(Package::parse(&second)?),
        )?;
        assert_eq!(after[0]["enabled"], false);
        assert_eq!(after[0]["version"], "1.1.0");
        assert_ne!(before[0]["revision"], after[0]["revision"]);
        Ok(())
    }
    #[test]
    fn plugin_limits_and_scope_validation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(&dir.path().join("test.sqlite"))?;
        assert!(grants(&db, CLAM, &["local".to_owned()]).is_err());
        assert!(grants(&db, COUNT, &["local".to_owned()]).is_err());
        let jobs = Jobs::default();
        let job = acquire(&jobs, "demo.stats", "window")?;
        assert!(acquire(&jobs, "demo.stats", "window").is_err());
        drop(job);
        let _second = acquire(&jobs, "demo.stats", "window")?;
        let data = Package::parse(&sample("overview")?)?;
        assert!(
            data.execute(Some(json!("a".repeat(3 * 1024 * 1024))))
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn docker_scope_and_revision() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(&dir.path().join("test.sqlite"))?;
        let dev = db.save(
            Device {
                name: "test".into(),
                host: "sample.test".into(),
                ..Default::default()
            },
            None,
        )?;
        let other = db.save(
            Device {
                name: "other".into(),
                host: "other.test".into(),
                ..Default::default()
            },
            None,
        )?;
        let text = sample("docker")?;
        let rows = change(
            &db,
            Change {
                terminal_scopes: HashSet::new(),
                mcp_scopes: HashSet::new(),
                op: "install".into(),
                id: "tern.docker".into(),
                scopes: vec![dev.id.clone()],
                text: Some(text.clone()),
                revision: None,
            },
            Some(Package::parse(&text)?),
        )?;
        let mut req = Request {
            plugin: "tern.docker".into(),
            revision: rows[0]["revision"].as_str().unwrap().into(),
            id: Some("session".into()),
            hours: 1,
            path: None,
            total: None,
            docker: Some(crate::docker::Operation::List),
        };
        authorize(&db, &req, Some(&dev))?;
        assert!(authorize(&db, &req, None).is_err());
        assert!(authorize(&db, &req, Some(&other)).is_err());
        req.docker = None;
        assert!(authorize(&db, &req, Some(&dev)).is_err());
        req.docker = Some(crate::docker::Operation::List);
        req.revision = "expired".into();
        assert!(authorize(&db, &req, Some(&dev)).is_err());
        Ok(())
    }
    #[test]
    fn independent_signed_tools() -> Result<()> {
        let docker = Package::parse(&sample("docker")?)?;
        assert_eq!(
            docker.execute(Some(json!({"containers":[{"state":"running"}]})))?["headline"],
            "1 个容器 · 1 个运行中"
        );
        let overview = Package::parse(&sample("overview")?)?;
        assert_eq!(
            overview.execute(Some(json!({"total":4,"online":3})))?["rows"][1][1],
            "75%"
        );
        let clam = Package::parse(&sample("clam")?)?;
        assert_eq!(
            clam.execute(Some(json!({"op":"probe","out":"ClamAV 1.4","code":0})))?["ready"],
            true
        );
        assert_eq!(
            clam.execute(Some(
                json!({"op":"scan","out":"file: Test FOUND","err":"","code":1,"at":1760000000})
            ))?["alerts"][0]["priority"],
            2
        );
        let logs = Package::parse(&sample("logs")?)?;
        let events = format!(
            "TERN_NOW 1760000060\nSOURCE journal\n{}AUTH 1760000050 192.0.2.1 ok\nTERN_END",
            "AUTH 1760000000 192.0.2.1 fail\n".repeat(6)
        );
        assert_eq!(
            logs.execute(Some(json!({"events":events,"local":false,"hours":1})))?["alerts"][0]["priority"],
            2
        );
        Ok(())
    }
    #[test]
    fn signed_module_limits_and_updates() -> Result<()> {
        let text = sample("overview")?;
        assert!(Package::parse(&text.replace("sample.overview", "other.overview")).is_err());
        let original = Package::parse(&text)?;
        let mut pkg = Package::parse(&text)?;
        assert!(original.check_update(&pkg).is_err());
        pkg.meta.version = "1.1.0".to_owned();
        original.check_update(&pkg)?;
        pkg.key = "untrusted".to_owned();
        assert!(original.check_update(&pkg).is_err());
        pkg.bytes = vec![0; 64];
        assert!(pkg.execute(None).is_err());
        assert!(validate_view(json!({"headline":"ok","rows":[[{}]]})).is_err());
        assert!(github_base("owner/../repo").is_err());
        assert!(github_base("owner/repo").is_ok());
        assert!(!catalog_file("../test.tern"));
        Ok(())
    }
    #[test]
    fn install_revoke_isolate_and_uninstall() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(&dir.path().join("test.sqlite"))?;
        let logs = sample("logs")?;
        let id = "tern.logs".to_string();
        let mut r = Request {
            plugin: id.clone(),
            revision: String::new(),
            id: None,
            path: None,
            hours: 1,
            total: None,
            docker: None,
        };
        assert!(authorize(&db, &r, None).is_err());
        let items = change(
            &db,
            Change {
                terminal_scopes: HashSet::new(),
                mcp_scopes: HashSet::new(),
                op: "install".into(),
                id: id.clone(),
                scopes: vec!["local".into()],
                text: Some(logs.clone()),
                revision: None,
            },
            Some(Package::parse(&logs)?),
        )?;
        r.revision = items[0]["revision"].as_str().unwrap().to_owned();
        authorize(&db, &r, None)?;
        r.path = Some("/tmp".into());
        assert!(authorize(&db, &r, None).is_err());
        r.path = None;
        change(
            &db,
            Change {
                terminal_scopes: HashSet::new(),
                mcp_scopes: HashSet::new(),
                op: "disable".into(),
                id: id.clone(),
                scopes: vec![],
                text: None,
                revision: Some(r.revision.clone()),
            },
            None,
        )?;
        assert!(authorize(&db, &r, None).is_err());
        change(
            &db,
            Change {
                terminal_scopes: HashSet::new(),
                mcp_scopes: HashSet::new(),
                op: "remove".into(),
                id,
                scopes: vec![],
                text: None,
                revision: None,
            },
            None,
        )?;
        assert!(list(&db)?.is_empty());
        Ok(())
    }

    #[test]
    fn ui_and_mcp_permissions_are_isolated() -> Result<()> {
        use crate::{
            docker::Operation,
            policy::{self, Action, Decision},
            store::{Access, Mode, UiAccess},
        };
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let ui_only = db.save(
            Device {
                name: "ui-only".into(),
                host: "ui.example".into(),
                access: Access::Off,
                ui_access: UiAccess::All,
                mode: Mode::Full,
                ..Default::default()
            },
            None,
        )?;
        let mcp_only = db.save(
            Device {
                name: "mcp-only".into(),
                host: "mcp.example".into(),
                access: Access::All,
                ui_access: UiAccess::Read,
                mode: Mode::Full,
                ..Default::default()
            },
            None,
        )?;
        let docker = include_str!("../extensions/docker.tern").to_owned();
        let pkg = Package::parse(&docker)?;
        let id = pkg.meta.id.clone();

        // Device with MCP Off but UI All can enable terminal_scopes and pass docker control check.
        let installed = change(
            &db,
            Change {
                op: "install".into(),
                id: id.clone(),
                revision: None,
                text: Some(docker.clone()),
                scopes: vec![ui_only.id.clone(), mcp_only.id.clone()],
                mcp_scopes: HashSet::new(),
                terminal_scopes: HashSet::from([ui_only.id.clone()]),
            },
            Some(pkg),
        )?;
        let rev = installed[0]["revision"].as_str().unwrap().to_owned();
        assert_eq!(installed[0]["terminalScopes"], json!([ui_only.id]));
        assert!(installed[0]["mcpScopes"].as_array().unwrap().is_empty());
        let restart = Operation::Restart { id: "a".repeat(64) };
        assert!(restart.check(&ui_only.ui_access).is_ok());
        assert!(matches!(
            policy::decide(
                &ui_only,
                &Action::Exec {
                    command: "pwd".into()
                }
            ),
            Decision::Deny(_)
        ));
        assert!(mcp_tools::schemas(&db)?.is_empty());

        // Enabling MCP scopes on ui_only (access: Off) must be rejected.
        assert!(
            change(
                &db,
                Change {
                    op: "enable".into(),
                    id: id.clone(),
                    revision: Some(rev.clone()),
                    text: None,
                    scopes: vec![ui_only.id.clone()],
                    mcp_scopes: HashSet::from([ui_only.id.clone()]),
                    terminal_scopes: HashSet::new(),
                },
                None,
            )
            .is_err()
        );

        // Device with MCP All but UI Read cannot enable terminal_scopes or restart via UI.
        assert!(restart.check(&mcp_only.ui_access).is_err());
        assert!(
            change(
                &db,
                Change {
                    op: "enable".into(),
                    id: id.clone(),
                    revision: Some(rev.clone()),
                    text: None,
                    scopes: vec![mcp_only.id.clone()],
                    mcp_scopes: HashSet::new(),
                    terminal_scopes: HashSet::from([mcp_only.id.clone()]),
                },
                None,
            )
            .is_err()
        );

        // But MCP scopes ARE allowed on mcp_only, while terminal_scopes remains empty.
        let updated = change(
            &db,
            Change {
                op: "enable".into(),
                id,
                revision: Some(rev),
                text: None,
                scopes: vec![mcp_only.id.clone()],
                mcp_scopes: HashSet::from([mcp_only.id.clone()]),
                terminal_scopes: HashSet::new(),
            },
            None,
        )?;
        assert_eq!(updated[0]["mcpScopes"], json!([mcp_only.id]));
        assert!(updated[0]["terminalScopes"].as_array().unwrap().is_empty());
        assert!(!mcp_tools::schemas(&db)?.is_empty());
        Ok(())
    }

    #[test]
    fn device_scope_reset_revokes_grants_for_same_device_id() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        let device = db.save(
            Device {
                name: "same-device".into(),
                host: "device.test".into(),
                access: crate::store::Access::All,
                ui_access: crate::store::UiAccess::All,
                ..Default::default()
            },
            None,
        )?;
        let text = include_str!("../extensions/docker.tern").to_owned();
        let package = Package::parse(&text)?;
        let id = package.meta.id.clone();
        change(
            &db,
            Change {
                op: "install".into(),
                id: id.clone(),
                revision: None,
                text: Some(text.clone()),
                scopes: vec![device.id.clone()],
                mcp_scopes: HashSet::from([device.id.clone()]),
                terminal_scopes: HashSet::from([device.id.clone()]),
            },
            Some(package),
        )?;
        assert!(!mcp_tools::schemas(&db)?.is_empty());
        let before = load(&db, &id)?.unwrap();
        let tx = db.db.unchecked_transaction()?;
        clear_device_scopes(&db)?;
        tx.commit()?;
        let after = load(&db, &id)?.unwrap();
        assert_ne!(after.revision, before.revision);
        assert_eq!(after.text, text);
        assert!(
            after.scopes.is_empty()
                && after.mcp_scopes.is_empty()
                && after.terminal_scopes.is_empty()
        );
        assert_eq!(db.device(&device.id)?.0, device);
        assert!(mcp_tools::schemas(&db)?.is_empty());
        Ok(())
    }
    #[tokio::test]
    #[ignore = "本机只读日志"]
    async fn windows_report() -> Result<()> {
        let report = Package::parse(&sample("logs")?)?.execute(Some(providers::local(1).await?))?;
        assert!(report["rows"].is_array());
        Ok(())
    }
    #[tokio::test]
    #[ignore = "授权设备上独立验证日志与扫描引擎状态，不扫描文件"]
    async fn linux_report() -> Result<()> {
        let host = std::env::var("SSH_AS_TEST_HOST")?;
        let device = Device {
            name: host.clone(),
            host,
            ..Device::default()
        };
        let log = providers::remote(&device, "", 24).await?;
        assert!(!log["events"].as_str().unwrap().contains("ENGINE "));
        let report = Package::parse(&sample("logs")?)?.execute(Some(log))?;
        assert!(report["rows"].is_array());
        let probe = providers::probe(&device, "").await?;
        let result = Package::parse(&sample("clam")?)?.execute(Some(probe))?;
        println!("ClamAV available: {}", result["ready"] == true);
        Ok(())
    }
}

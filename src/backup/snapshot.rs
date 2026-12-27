use crate::{
    Device, Store, plugins,
    store::{Access, Auth, Group, Mode, UiAccess, now, protect},
};
use anyhow::{Context, Result, ensure};
use ring::digest::{Context as Digest, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RestoreMode {
    #[default]
    Merge,
    Replace,
}

type Choices = HashMap<String, bool>;
pub(super) type Review<'a> = (&'a Value, &'a Choices);

pub(super) fn fingerprint(db: &Store) -> Result<[u8; 32]> {
    let mut digest = Digest::new(&SHA256);
    for query in [
        "SELECT id,data,secret FROM devices ORDER BY rowid",
        "SELECT device,alias FROM unselected ORDER BY device",
        "SELECT id,name,parent FROM device_groups ORDER BY rowid",
        "SELECT key,value FROM settings WHERE key IN ('prefs','plugin_restore','recent','layout')
         OR key LIKE 'tool:%' ORDER BY key",
    ] {
        digest.update(query.as_bytes());
        let mut stmt = db.db.prepare(query)?;
        let fields = stmt.column_count();
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            for i in 0..fields {
                let value = row.get_ref(i)?.as_str()?;
                digest.update(&(value.len() as u64).to_le_bytes());
                digest.update(value.as_bytes());
            }
        }
    }
    Ok(digest.finish().as_ref().try_into()?)
}

pub(super) fn check_choices(conflicts: &Value, answers: &Choices) -> Result<()> {
    let keys: HashSet<_> = conflicts
        .as_array()
        .context("预览已失效")?
        .iter()
        .filter_map(|c| c["key"].as_str())
        .collect();
    ensure!(
        keys.len() == answers.len() && keys.iter().all(|key| answers.contains_key(*key)),
        "请为预览中的每个冲突选择处理方式"
    );
    Ok(())
}

pub(super) struct CredentialCheck {
    device: Device,
    secret: String,
}

impl CredentialCheck {
    pub(super) fn collect(db: &Store) -> Result<Vec<Self>> {
        let mut stmt = db.db.prepare(
            "SELECT data,secret FROM devices
             WHERE id NOT IN (SELECT device FROM unselected) ORDER BY rowid",
        )?;
        let mut rows = stmt.query([])?;
        let mut checks = vec![];
        while let Some(row) = rows.next()? {
            let device: Device = serde_json::from_str(row.get_ref(0)?.as_str()?)?;
            if device.auth != Auth::Agent {
                checks.push(Self {
                    device,
                    secret: row.get(1)?,
                });
            }
        }
        Ok(checks)
    }

    pub(super) fn issue(self) -> Option<Value> {
        self.issue_with(|secret| Ok(Zeroizing::new(protect(secret, false)?)))
    }

    fn issue_with(&self, decrypt: impl FnOnce(&str) -> Result<Zeroizing<String>>) -> Option<Value> {
        let reason = if self.secret.is_empty() {
            (self.device.auth == Auth::Password).then_some("missing")?
        } else {
            decrypt(&self.secret).err()?;
            "decryptFailed"
        };
        Some(json!({
            "id": self.device.id, "name": self.device.name, "host": self.device.host, "reason": reason
        }))
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    schema: u32,
    created: u64,
    devices: Vec<Device>,
    groups: Vec<Group>,
    preferences: Value,
    plugins: Vec<Reference>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    id: String,
    kind: String,
    name: String,
    version: Option<String>,
    fingerprint: Option<String>,
    repo: Option<String>,
}

fn current_prefs(db: &Store) -> Result<Value> {
    Ok(db
        .get("prefs")?
        .map(|s| serde_json::from_str::<Value>(&s))
        .transpose()?
        .filter(|p| p.is_object())
        .unwrap_or_else(|| json!({})))
}
fn clean_text(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() <= max && !s.chars().any(char::is_control))
}
fn valid_workspace(space: &Value) -> bool {
    let list = |v: &Value, n: usize| {
        v.as_array().is_some_and(|a| {
            a.len() == n
                && a.iter().all(|x| {
                    x.as_str().is_some_and(|s| {
                        s.len() < 40 && s.bytes().all(|b| b"0123456789.-px%".contains(&b))
                    })
                })
        })
    };
    clean_text(&space["name"], 192)
        && space["name"] != ""
        && list(&space["size"], 2)
        && list(&space["box"], 4)
        && space["tabs"].as_array().is_some_and(|tabs| {
            !tabs.is_empty()
                && tabs.len() <= 100
                && tabs.iter().all(|tab| {
                    (tab["title"].is_null() || clean_text(&tab["title"], 512))
                        && matches!(tab["direction"].as_str(), Some("row" | "column"))
                        && tab["panes"].as_array().is_some_and(|panes| {
                            !panes.is_empty()
                                && panes.len() <= 4
                                && panes.iter().all(|p| {
                                    p["id"]
                                        .as_str()
                                        .is_some_and(|id| matches!(id, "" | "@wsl") || valid_id(id))
                                        && (p["path"].is_null() || clean_text(&p["path"], 8192))
                                        && (p["docker"].is_null()
                                            || p["docker"]["names"].as_array().is_some_and(
                                                |names| {
                                                    names.len() <= 10
                                                        && names.iter().all(|s| clean_text(s, 512))
                                                },
                                            ))
                                })
                        })
                })
        })
}
const PREFERENCES: &[&str] = &[
    "language",
    "scale",
    "highContrast",
    "shortcuts",
    "directories",
    "docker-stars",
    "workspaces",
    "font",
    "theme",
    "followSystem",
    "lightTheme",
    "darkTheme",
    "terminalTheme",
    "typeface",
    "lineHeight",
    "cursor",
    "blink",
    "bold",
    "prompt",
    "completion",
    "metrics",
    "autoFiles",
    "autoReconnect",
    "approvalTtl",
    "dockRight",
    "restore",
    "widgets",
    "shell",
    "powershell",
];
fn preferences(input: &Value) -> Result<Value> {
    let mut output = json!({});
    for &k in PREFERENCES {
        if let Some(v) = input.get(k) {
            let valid = match k {
                "scale" => matches!(v.as_u64(), Some(90 | 100 | 110 | 125 | 150)),
                "shortcuts" => v.as_object().is_some_and(|o| {
                    let mut unique = HashSet::new();
                    o.len() == 7
                        && ["p", "j", "t", "k", "w", "f", "d"].iter().all(|k| {
                            v[*k].as_str().is_some_and(|x| {
                                x.len() == 1
                                    && x.as_bytes()[0].is_ascii_lowercase()
                                    && !matches!(x, "c" | "v")
                                    && unique.insert(x)
                            })
                        })
                }),
                "language" => matches!(v.as_str(), Some("zh-CN" | "en")),
                "directories" | "docker-stars" => v.as_object().is_some_and(|map| {
                    map.len() <= 10000
                        && map.iter().all(|(id, items)| {
                            valid_id(id)
                                && items.as_array().is_some_and(|a| {
                                    a.len() <= 2000 && a.iter().all(|s| clean_text(s, 8192))
                                })
                        })
                }),
                "workspaces" => v.as_array().is_some_and(|items| {
                    let mut names = HashSet::new();
                    items.len() <= 200
                        && items
                            .iter()
                            .all(|s| valid_workspace(s) && names.insert(&s["name"]))
                }),
                "font" => v.as_u64().is_some_and(|n| (10..=28).contains(&n)),
                "approvalTtl" => v.as_u64().is_some_and(|n| (30..=300).contains(&n)),
                "lineHeight" => v.as_f64().is_some_and(|n| (1.0..=1.5).contains(&n)),
                "widgets" | "shell" | "powershell" => v.as_array().is_some_and(|a| {
                    a.len() <= 100
                        && a.iter().all(|entry| {
                            entry.as_str().is_some_and(|s| {
                                s.chars().count() <= 500
                                    && !s.chars().any(|c| {
                                        c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')
                                    })
                            })
                        })
                }),
                "theme" | "lightTheme" | "darkTheme" | "terminalTheme" | "typeface" | "cursor"
                | "prompt" => v
                    .as_str()
                    .is_some_and(|s| s.len() <= 120 && !s.chars().any(char::is_control)),
                _ => v.is_boolean(),
            };
            ensure!(valid, "不支持的设置项 {k}");
            output[k] = v.clone();
        }
    }
    Ok(output)
}
fn strip(dev: &mut Device) {
    dev.saved = false;
    dev.access = Access::Off;
    dev.ui_access = UiAccess::Read;
    dev.mode = Mode::Ask;
    dev.allow.clear();
    dev.root.clear();
}
impl Snapshot {
    pub fn capture(db: &Store) -> Result<Self> {
        let mut devices = db.devices()?;
        for dev in &mut devices {
            strip(dev)
        }
        let prefs = current_prefs(db)?;
        let mut refs = vec![];
        let tools = plugins::list(db)?;
        for p in tools
            .iter()
            .chain(prefs["packs"].as_array().into_iter().flatten())
        {
            if p["broken"] == true {
                continue;
            }
            let id = p["id"].as_str().context("插件清单格式错误")?.to_owned();
            let repo = prefs["packageSources"][&id].as_str().map(str::to_string);
            refs.push(Reference {
                id,
                kind: p["kind"].as_str().unwrap_or_default().to_owned(),
                name: p["name"].as_str().unwrap_or_default().to_owned(),
                version: p["version"].as_str().map(str::to_string),
                fingerprint: p["fingerprint"].as_str().map(str::to_string),
                repo,
            })
        }
        for item in pending(db)? {
            if !refs.iter().any(|r| r.id == item.id) {
                refs.push(item)
            }
        }
        let result = Self {
            schema: 1,
            created: now(),
            devices,
            groups: db.groups()?,
            preferences: preferences(&prefs)?,
            plugins: refs,
        };
        result.validate()?;
        Ok(result)
    }
    pub fn summary(&self) -> Value {
        json!({"devices":self.devices.len(),"groups":self.groups.len(),"created":self.created,"plugins":self.plugins.len(),"commands":(["shell","powershell"].iter().filter_map(|k|self.preferences[*k].as_array()).map(Vec::len).sum::<usize>())})
    }
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.schema == 1
                && self.devices.len() <= 10000
                && self.groups.len() <= 2000
                && self.plugins.len() <= 56,
            "备份格式或数量不支持"
        );
        preferences(&self.preferences)?;
        let mut ids = HashSet::new();
        let mut parents = HashMap::new();
        for g in &self.groups {
            ensure!(
                valid_id(&g.id)
                    && parents.insert(&g.id, &g.parent).is_none()
                    && !g.name.trim().is_empty()
                    && g.name.chars().count() <= 48
                    && !g.name.chars().any(char::is_control),
                "无效分组"
            );
        }
        for g in &self.groups {
            let mut id = &g.parent;
            for depth in 0..=64 {
                if id.is_empty() {
                    break;
                }
                ensure!(depth < 64, "分组循环或层级过深");
                id = parents.get(id).context("缺少上级组")?;
            }
        }
        for d in &self.devices {
            d.validate()?;
            ensure!(
                valid_id(&d.id)
                    && ids.insert(&d.id)
                    && (d.group.is_empty() || parents.contains_key(&d.group)),
                "无效设备或分组"
            );
        }
        for p in &self.plugins {
            ensure!(
                matches!(p.kind.as_str(), "tool" | "theme" | "widget")
                    && !p.id.is_empty()
                    && p.id.len() <= 80
                    && p.id.bytes().all(|b| b.is_ascii_lowercase()
                        || b.is_ascii_digit()
                        || matches!(b, b'-' | b'.'))
                    && p.name.len() <= 160
                    && p.repo.as_ref().is_none_or(|s| s.len() <= 210)
                    && p.fingerprint
                        .as_ref()
                        .is_none_or(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())),
                "无效插件引用"
            );
        }
        Ok(())
    }
    pub fn preview(&self, db: &Store, mode: RestoreMode) -> Result<Value> {
        let tx = db.db.unchecked_transaction()?;
        let local_counts = json!({
            "devices": db.devices()?.len(), "groups": db.groups()?.len(),
            "plugins": plugins::list(db)?.len()
        });
        let mut result = self.apply_tx(db, mode, None)?;
        tx.rollback()?;
        result["localCounts"] = local_counts;
        Ok(result)
    }
    pub fn apply_tx(
        &self,
        db: &Store,
        mode: RestoreMode,
        review: Option<Review<'_>>,
    ) -> Result<Value> {
        self.validate()?;
        ensure!(!db.db.is_autocommit(), "恢复需要数据库事务");
        let replace = mode == RestoreMode::Replace;
        if replace {
            db.db.execute_batch(
                "DELETE FROM unselected;
                 DELETE FROM devices;
                 DELETE FROM device_groups;
                 DELETE FROM settings WHERE key IN ('recent','layout','plugin_restore');",
            )?;
            plugins::clear_device_scopes(db)?;
        }
        let mut conflicts = vec![];
        let mut choose = |key: String, name: &str, local: Value, incoming: Value| {
            conflicts.push(json!({"key":key,"name":name,"local":local,"incoming":incoming}));
            review
                .and_then(|(_, answers)| answers.get(&key))
                .copied()
                .unwrap_or(false)
        };
        let mut existing = db.groups()?;
        let mut group_names = HashMap::from([(String::new(), "根目录".to_string())]);
        for g in self.groups.iter().chain(existing.iter()) {
            group_names.insert(g.id.clone(), g.name.clone());
        }
        let mut map = HashMap::from([(String::new(), String::new())]);
        let mut remaining = self.groups.iter().collect::<Vec<_>>();
        while !remaining.is_empty() {
            let mut pending = vec![];
            for g in remaining {
                let Some(parent) = map.get(&g.parent) else {
                    pending.push(g);
                    continue;
                };
                let id = if let Some(prev) = existing.iter_mut().find(|prev| prev.id == g.id) {
                    if (prev.parent != *parent || prev.name != g.name)
                        && choose(
                            format!("g:{}", g.id),
                            "设备组",
                            json!([prev.name, group_names.get(&prev.parent)]),
                            json!([g.name, group_names.get(parent)]),
                        )
                    {
                        let next = db.save_group(Group {
                            id: g.id.clone(),
                            name: g.name.clone(),
                            parent: parent.clone(),
                        })?;
                        *prev = next;
                    }
                    prev.id.clone()
                } else if let Some(prev) = existing.iter().find(|prev| {
                    !replace
                        && &prev.parent == parent
                        && prev.name.eq_ignore_ascii_case(g.name.trim())
                }) {
                    prev.id.clone()
                } else {
                    db.db.execute(
                        "INSERT INTO device_groups VALUES(?,?,?)",
                        rusqlite::params![g.id, g.name.trim(), parent],
                    )?;
                    existing.push(Group {
                        id: g.id.clone(),
                        name: g.name.clone(),
                        parent: parent.clone(),
                    });
                    g.id.clone()
                };
                map.insert(g.id.clone(), id);
            }
            remaining = pending;
        }
        let known = db.devices()?;
        let mut device_ids = HashMap::new();
        let mut added = 0;
        let mut updated = 0;
        for mut d in self.devices.clone() {
            device_ids.insert(d.id.clone(), d.id.clone());
            d.group = map[&d.group].clone();
            strip(&mut d);
            if let Some(prev) = known.iter().find(|k| k.id == d.id).or_else(|| {
                known
                    .iter()
                    .find(|k| k.same_connection(&d) && k.name == d.name && k.group == d.group)
            }) {
                device_ids.insert(d.id.clone(), prev.id.clone());
                d.id = prev.id.clone();
                let mut clean = prev.clone();
                strip(&mut clean);
                let display = |device: &Device| {
                    let mut value = json!(device);
                    value["group"] = json!(group_names.get(&device.group));
                    value
                };
                if clean == d
                    || !choose(
                        format!("d:{}", prev.id),
                        &prev.name,
                        display(&clean),
                        display(&d),
                    )
                {
                    continue;
                }
                let same = prev.same_connection(&d);
                if same {
                    d.saved = prev.saved;
                    d.mode = prev.mode.clone();
                    d.access = prev.access.clone();
                    d.ui_access = prev.ui_access;
                    d.allow = prev.allow.clone();
                    d.root = prev.root.clone();
                }
                db.db.execute("UPDATE devices SET data=?, secret=CASE WHEN ? THEN secret ELSE '' END WHERE id=?",rusqlite::params![serde_json::to_string(&d)?,same,d.id])?;
                updated += 1;
            } else {
                db.db.execute(
                    "INSERT INTO devices(id,data,secret) VALUES (?,?, '')",
                    rusqlite::params![d.id, serde_json::to_string(&d)?],
                )?;
                added += 1;
            }
        }
        let mut prefs = current_prefs(db)?;
        if replace {
            let prefs = prefs.as_object_mut().context("设置格式异常")?;
            for &key in PREFERENCES {
                prefs.remove(key);
            }
        }
        for (k, v) in preferences(&self.preferences)?.as_object().unwrap() {
            if matches!(k.as_str(), "directories" | "docker-stars") {
                if prefs[k].is_null() {
                    prefs[k] = json!({});
                }
                for (source, entries) in v.as_object().unwrap() {
                    let Some(id) = device_ids.get(source) else {
                        continue;
                    };
                    if prefs[k][id].is_null() {
                        prefs[k][id] = json!([]);
                    }
                    let dest = prefs[k][id].as_array_mut().context("收藏格式异常")?;
                    for item in entries.as_array().unwrap() {
                        if !dest.contains(item) {
                            dest.push(item.clone())
                        }
                    }
                }
                continue;
            }
            if k == "workspaces" {
                if prefs[k].is_null() {
                    prefs[k] = json!([]);
                }
                let dest = prefs[k].as_array_mut().context("工作空间格式异常")?;
                for mut space in v.as_array().unwrap().clone() {
                    for tab in space["tabs"].as_array_mut().unwrap() {
                        for pane in tab["panes"].as_array_mut().unwrap() {
                            let id = pane["id"].as_str().unwrap();
                            if !matches!(id, "" | "@wsl") {
                                pane["id"] = json!(
                                    device_ids
                                        .get(id)
                                        .map(String::as_str)
                                        .unwrap_or("missing-device")
                                );
                            }
                        }
                    }
                    let name = space["name"].as_str().unwrap();
                    if let Some(prev) = dest.iter_mut().find(|s| s["name"] == name) {
                        if *prev != space
                            && choose(format!("w:{name}"), name, prev.clone(), space.clone())
                        {
                            *prev = space
                        }
                    } else {
                        dest.push(space)
                    }
                }
                continue;
            }
            if let (Some(a), Some(b)) =
                (prefs.get_mut(k).and_then(Value::as_array_mut), v.as_array())
            {
                for item in b {
                    if !a.contains(item) {
                        a.push(item.clone())
                    }
                }
            } else if prefs[k].is_null()
                || (prefs[k] != *v && choose(format!("p:{k}"), k, prefs[k].clone(), v.clone()))
            {
                prefs[k] = v.clone()
            }
        }
        preferences(&prefs)?;
        db.put("prefs", &serde_json::to_string(&prefs)?)?;
        let mut queue = pending(db)?;
        let installed = plugins::list(db)?;
        queue.retain(|p| {
            !installed
                .iter()
                .chain(prefs["packs"].as_array().into_iter().flatten())
                .any(|e| e["id"] == p.id)
        });
        for p in &self.plugins {
            if !queue.iter().any(|e| e.id == p.id)
                && !installed
                    .iter()
                    .chain(prefs["packs"].as_array().into_iter().flatten())
                    .any(|e| e["id"] == p.id)
            {
                queue.push(p.clone())
            }
        }
        ensure!(queue.len() <= 56, "待安装插件超过上限，请先处理现有清单");
        db.put("plugin_restore", &serde_json::to_string(&queue)?)?;
        let conflicts = Value::Array(conflicts);
        if let Some((before, answers)) = review {
            ensure!(before == &conflicts, "本地数据已变化，请重新预览");
            check_choices(&conflicts, answers)?;
        }
        db.log(
            "备份",
            if replace {
                "全量恢复"
            } else {
                "合并恢复"
            },
            &format!("新增 {added} 台，更新 {updated} 台"),
        )?;
        Ok(
            json!({"mode":mode,"added":added,"updated":updated,"plugins":queue.len(),"conflicts":conflicts,"summary":self.summary()}),
        )
    }
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
}
fn pending(db: &Store) -> Result<Vec<Reference>> {
    Ok(serde_json::from_str(
        &db.get("plugin_restore")?.unwrap_or_else(|| "[]".into()),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn merge(snapshot: &Snapshot, db: &Store, review: Review<'_>) -> Result<Value> {
        let tx = db.db.unchecked_transaction()?;
        let result = snapshot.apply_tx(db, RestoreMode::Merge, Some(review))?;
        tx.commit()?;
        Ok(result)
    }
    #[test]
    fn mapped_workspaces() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Store::open(&dir.path().join("a"))?;
        let b = Store::open(&dir.path().join("b"))?;
        let dev = Device {
            name: "host".into(),
            host: "example.org".into(),
            ..Default::default()
        };
        let src = a.save(dev.clone(), None)?.id;
        let dest = b.save(dev, None)?.id;
        let space = json!({"name":"work","size":["",""],"box":["","","",""],"tabs":[{"direction":"row","panes":[{"id":src}]}]});
        a.put("prefs",&json!({"language":"en","directories":{&src:["/srv"]},"docker-stars":{&src:["web"]},"workspaces":[space]}).to_string())?;
        b.put(
            "prefs",
            &json!({"directories":{&dest:["/local"]}}).to_string(),
        )?;
        let mut snap = Snapshot::capture(&a)?;
        merge(&snap, &b, (&json!([]), &HashMap::new()))?;
        let p = current_prefs(&b)?;
        assert_eq!(p["workspaces"][0]["tabs"][0]["panes"][0]["id"], dest);
        assert_eq!(p["directories"][&dest], json!(["/local", "/srv"]));
        assert_eq!(p["docker-stars"][&dest], json!(["web"]));
        assert_eq!(p["language"], "en");
        snap.preferences["workspaces"][0]["tabs"][0]["title"] = json!("incoming");
        let conflicts = snap.preview(&b, RestoreMode::Merge)?["conflicts"].clone();
        assert_eq!(conflicts[0]["key"], "w:work");
        merge(
            &snap,
            &b,
            (&conflicts, &HashMap::from([("w:work".into(), true)])),
        )?;
        assert_eq!(
            current_prefs(&b)?["workspaces"][0]["tabs"][0]["title"],
            "incoming"
        );
        Ok(())
    }
    #[test]
    fn portable_merge() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Store::open(&dir.path().join("source.db"))?;
        let group = a.save_group(Group {
            id: String::new(),
            name: "group".into(),
            parent: String::new(),
        })?;
        a.save(
            Device {
                name: "sample".into(),
                host: "example.org".into(),
                group: group.id,
                access: Access::All,
                ui_access: UiAccess::All,
                mode: Mode::Full,
                ..Default::default()
            },
            None,
        )?;
        a.db.execute("UPDATE devices SET secret='EXCLUDED_DATA'", [])?;
        a.put("mcp_key", "EXCLUDED_DATA")?;
        a.put("prefs",r#"{"font":16,"packs":[{"kind":"theme","id":"demo.test","name":"theme","ui":"EXCLUDED_DATA"}]}"#)?;
        let bytes = serde_json::to_string(&Snapshot::capture(&a)?)?;
        assert!(!bytes.contains("EXCLUDED_DATA"));
        let b = Store::open(&dir.path().join("dest.db"))?;
        for expected in [1, 0] {
            assert_eq!(
                merge(
                    &serde_json::from_str::<Snapshot>(&bytes)?,
                    &b,
                    (&json!([]), &HashMap::new())
                )?["added"],
                expected
            )
        }
        assert_eq!(b.devices()?[0].access, Access::Off);
        assert_eq!(b.devices()?[0].ui_access, UiAccess::Read);
        assert_eq!(b.groups()?.len(), 1);
        assert_eq!(current_prefs(&b)?["font"], 16);
        assert!(!b.get("plugin_restore")?.unwrap().contains("EXCLUDED_DATA"));
        let snap = Snapshot::capture(&a)?;
        b.save(
            Device {
                host: "another".into(),
                name: "local only".into(),
                ..Default::default()
            },
            None,
        )?;
        let mut changed = b.devices()?[0].clone();
        changed.host = "changed.local".into();
        changed.access = Access::All;
        changed.ui_access = UiAccess::Write;
        b.save(changed, None)?;
        b.db.execute(
            "UPDATE devices SET secret='old-ciphertext' WHERE id=?",
            [&snap.devices[0].id],
        )?;
        let conflicts = snap.preview(&b, RestoreMode::Merge)?["conflicts"].clone();
        assert_eq!(conflicts.as_array().unwrap().len(), 1);
        assert!(merge(&snap, &b, (&conflicts, &HashMap::new())).is_err());
        for overwrite in [false, true] {
            let answers =
                HashMap::from([(conflicts[0]["key"].as_str().unwrap().to_string(), overwrite)]);
            merge(&snap, &b, (&conflicts, &answers))?;
            assert_eq!(b.devices()?.len(), 2);
            assert_eq!(
                b.devices()?[0].host,
                if overwrite {
                    "example.org"
                } else {
                    "changed.local"
                }
            );
        }
        assert_eq!(b.devices()?[0].access, Access::Off);
        assert_eq!(b.devices()?[0].ui_access, UiAccess::Read);
        assert!(b.device(&snap.devices[0].id)?.1.is_empty());

        // Same-connection conflict overwrite preserves existing local UI and MCP permissions.
        let mut same_conn = b.devices()?[0].clone();
        same_conn.access = Access::All;
        same_conn.ui_access = UiAccess::All;
        b.save(same_conn.clone(), None)?;
        b.db.execute(
            "UPDATE devices SET secret='same-connection-ciphertext' WHERE id=?",
            [&same_conn.id],
        )?;
        let mut incoming_same = Snapshot::capture(&a)?;
        incoming_same.devices[0].id = same_conn.id.clone();
        incoming_same.devices[0].host = same_conn.host.clone();
        incoming_same.devices[0].name = "renamed".into();
        let conflicts = incoming_same.preview(&b, RestoreMode::Merge)?["conflicts"].clone();
        let key = conflicts[0]["key"].as_str().unwrap().to_string();
        merge(
            &incoming_same,
            &b,
            (&conflicts, &HashMap::from([(key, true)])),
        )?;
        let (kept, secret) = b.device(&same_conn.id)?;
        assert_eq!(kept.name, "renamed");
        assert_eq!(kept.access, Access::All);
        assert_eq!(kept.ui_access, UiAccess::All);
        assert_eq!(secret, "same-connection-ciphertext");
        let mut invalid = Snapshot::capture(&a)?;
        invalid.groups[0].parent = invalid.groups[0].id.clone();
        assert!(merge(&invalid, &b, (&json!([]), &HashMap::new())).is_err());
        Ok(())
    }

    #[test]
    fn replace_rejects_duplicates_and_checks_preference_bounds() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        for ttl in [json!(29), json!(301), json!(30.1), json!("90")] {
            assert!(preferences(&json!({"approvalTtl":ttl})).is_err());
        }
        for ttl in [30, 90, 300] {
            assert_eq!(
                preferences(&json!({"approvalTtl":ttl}))?["approvalTtl"],
                ttl
            );
        }
        let mut snapshot = Snapshot::capture(&db)?;
        snapshot.groups = vec![
            Group {
                id: "child".into(),
                name: "Child".into(),
                parent: "parent".into(),
            },
            Group {
                id: "parent".into(),
                name: "Parent".into(),
                parent: String::new(),
            },
            Group {
                id: "duplicate".into(),
                name: " CHILD ".into(),
                parent: "parent".into(),
            },
        ];
        assert!(snapshot.preview(&db, RestoreMode::Replace).is_err());
        assert!(db.groups()?.is_empty());
        snapshot.groups.pop();
        assert!(snapshot.preview(&db, RestoreMode::Replace).is_ok());
        assert!(db.groups()?.is_empty());
        Ok(())
    }

    #[test]
    fn credentials_report_only_public_fields_and_keep_ciphertext() -> Result<()> {
        let db = Store::open(std::path::Path::new(":memory:"))?;
        for (id, auth, secret) in [
            ("missing", Auth::Password, ""),
            ("broken", Auth::Password, "invalid"),
            ("key", Auth::Key, "invalid"),
            ("config", Auth::Config, "invalid"),
            ("locked", Auth::Password, "locked"),
            ("normal", Auth::Password, "valid"),
            ("agent", Auth::Agent, "invalid"),
        ] {
            let dev = Device {
                id: id.into(),
                name: id.into(),
                host: "host.test".into(),
                auth,
                saved: !secret.is_empty(),
                ..Default::default()
            };
            db.db.execute(
                "INSERT INTO devices VALUES(?,?,?)",
                rusqlite::params![id, serde_json::to_string(&dev)?, secret],
            )?;
        }
        let before = fingerprint(&db)?;
        let checks = CredentialCheck::collect(&db)?;
        let issues: Vec<_> = checks
            .iter()
            .filter_map(|check| {
                check.issue_with(|secret| match secret {
                    "valid" => Ok(Zeroizing::new("transient-plaintext".into())),
                    "locked" => anyhow::bail!("keyring temporarily locked"),
                    _ => anyhow::bail!("damaged ciphertext"),
                })
            })
            .collect();
        assert_eq!(issues.len(), 5);
        for (issue, expected) in issues
            .iter()
            .zip(["missing", "broken", "key", "config", "locked"])
        {
            assert_eq!(issue["id"], expected);
            assert_eq!(
                issue["reason"],
                if expected == "missing" {
                    "missing"
                } else {
                    "decryptFailed"
                }
            );
            assert_eq!(issue.as_object().unwrap().len(), 4);
        }
        assert!(!json!(issues).to_string().contains("transient-plaintext"));
        assert_eq!(fingerprint(&db)?, before);
        assert_eq!(db.device("locked")?.1, "locked");
        Ok(())
    }
}

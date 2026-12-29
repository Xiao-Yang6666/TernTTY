use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(windows)]
use std::ptr::{null, null_mut};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(windows)]
use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
use zeroize::Zeroizing;

pub fn uid() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(unix)]
pub fn protect(value: &str, encrypt: bool) -> Result<String> {
    use ring::{
        aead::*,
        rand::{SecureRandom, SystemRandom},
    };
    let vault = keyring::Entry::new("app.terntty.desktop", "local-key-v1")?;
    let key = match vault.get_secret() {
        Ok(bytes) => Zeroizing::new(bytes),
        Err(keyring::Error::NoEntry) if encrypt => {
            let mut buf = Zeroizing::new(vec![0; 32]);
            SystemRandom::new()
                .fill(&mut buf)
                .map_err(|_| anyhow::anyhow!("随机数生成失败"))?;
            vault.set_secret(&buf)?;
            buf
        }
        Err(e) => return Err(e.into()),
    };
    let fail = || anyhow::anyhow!("系统钥匙串无法解锁凭据");
    let cipher = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).map_err(|_| fail())?);
    if encrypt {
        let mut nonce = [0; 12];
        SystemRandom::new().fill(&mut nonce).map_err(|_| fail())?;
        let mut data = Zeroizing::new(Vec::with_capacity(value.len() + AES_256_GCM.tag_len()));
        data.extend_from_slice(value.as_bytes());
        cipher
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::empty(),
                &mut *data,
            )
            .map_err(|_| fail())?;
        Ok(STANDARD.encode([&nonce[..], &data].concat()))
    } else {
        let mut data = Zeroizing::new(STANDARD.decode(value)?);
        ensure!(data.len() >= 28, "无效凭据");
        let (nonce, body) = data.split_at_mut(12);
        Ok(std::str::from_utf8(
            cipher
                .open_in_place(
                    Nonce::try_assume_unique_for_key(nonce).map_err(|_| fail())?,
                    Aad::empty(),
                    body,
                )
                .map_err(|_| fail())?,
        )?
        .to_owned())
    }
}
#[cfg(windows)]
pub fn protect(value: &str, encrypt: bool) -> Result<String> {
    use zeroize::Zeroize;

    #[derive(Default)]
    struct Output(CRYPT_INTEGER_BLOB);
    impl Output {
        fn bytes(&self) -> &[u8] {
            if self.0.pbData.is_null() || self.0.cbData == 0 {
                return &[];
            }
            // DPAPI owns the allocation until this guard releases it.
            unsafe { std::slice::from_raw_parts(self.0.pbData, self.0.cbData as usize) }
        }
    }
    impl Drop for Output {
        fn drop(&mut self) {
            if !self.0.pbData.is_null() {
                // DPAPI returns the allocation and its initialized length together.
                unsafe {
                    if self.0.cbData != 0 {
                        std::slice::from_raw_parts_mut(self.0.pbData, self.0.cbData as usize)
                            .zeroize();
                    }
                    LocalFree(self.0.pbData.cast());
                }
            }
        }
    }

    let mut bytes = Zeroizing::new(if encrypt {
        value.as_bytes().to_vec()
    } else {
        STANDARD.decode(value)?
    });
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len())?,
        pbData: bytes.as_mut_ptr(),
    };
    let mut output = Output::default();
    let success = unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output.0,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output.0,
            )
        }
    };
    ensure!(success != 0, "Windows 无法解锁凭据");
    let result = Zeroizing::new(output.bytes().to_vec());
    if encrypt {
        Ok(STANDARD.encode(&*result))
    } else {
        Ok(std::str::from_utf8(&result)?.to_owned())
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    Off,
    Read,
    Write,
    All,
}

#[derive(Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum UiAccess {
    Read,
    #[default]
    Write,
    All,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Ask,
    Auto,
    Full,
}

#[derive(Clone, Copy, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Auth {
    #[default]
    Config,
    Password,
    Key,
    Agent,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub parent: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(default)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub host: String,
    pub user: String,
    pub port: u16,
    pub group: String,
    pub auth: Auth,
    pub key: String,
    pub jump: String,
    pub favorite: bool,
    pub environment: String,
    pub timeout: u16,
    pub keepalive: u16,
    pub font_size: u8,
    pub color_scheme: String,
    pub access: Access,
    #[serde(default)]
    pub ui_access: UiAccess,
    pub mode: Mode,
    pub root: String,
    pub allow: Vec<String>,
    pub saved: bool,
}
impl Default for Device {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            host: String::new(),
            user: String::new(),
            port: 0,
            group: String::new(),
            auth: Auth::Config,
            key: String::new(),
            jump: String::new(),
            favorite: false,
            environment: String::new(),
            timeout: 12,
            keepalive: 25,
            font_size: 0,
            color_scheme: String::new(),
            access: Access::Off,
            ui_access: UiAccess::Write,
            mode: Mode::Auto,
            root: String::new(),
            allow: vec![],
            saved: false,
        }
    }
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('-')
        && s.len() < 256
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_:".contains(&c))
}
impl Device {
    pub fn shell_audit(&self, request_id: &str) -> String {
        json!({"tool":"run_shell","requestId":request_id,"environment":self.environment,"risk":"shell"}).to_string()
    }
    pub fn same_connection(&self, other: &Self) -> bool {
        self.host == other.host
            && self.port == other.port
            && self.user == other.user
            && self.key == other.key
            && self.jump == other.jump
            && self.auth == other.auth
    }
    pub fn validate(&self) -> Result<()> {
        ensure!(
            (3..=120).contains(&self.timeout)
                && (5..=300).contains(&self.keepalive)
                && matches!(self.font_size, 0 | 10..=28)
                && self.color_scheme.len() <= 120
                && !self.color_scheme.chars().any(char::is_control),
            "连接或显示参数无效"
        );
        ensure!(
            matches!(self.environment.as_str(), "" | "dev" | "test" | "prod"),
            "环境标记无效"
        );
        ensure!(
            identifier(&self.host) && (self.user.is_empty() || identifier(&self.user)),
            "请输入有效的主机名或 SSH 别名，用户名单独填写"
        );
        ensure!(
            self.jump.is_empty()
                || (self.jump.split('@').all(identifier) && self.jump.matches('@').count() <= 1),
            "跳板机格式应为 SSH 别名或 user@host:port"
        );
        ensure!(
            !self.key.contains(['\0', '\r', '\n', '"']) && !self.key.starts_with('-'),
            "密钥路径无效"
        );
        if self.auth != Auth::Config {
            ensure!(!self.user.is_empty() && self.port > 0, "请填写用户名和端口");
        }
        if self.auth == Auth::Key {
            ensure!(!self.key.trim().is_empty(), "请选择私钥文件");
        }
        if matches!(self.auth, Auth::Password | Auth::Agent) {
            ensure!(self.key.is_empty(), "请清除不适用的私钥");
        }
        ensure!(
            !self.name.trim().is_empty()
                && self.name.len() <= 120
                && !self.name.chars().any(char::is_control),
            "设备名称无效"
        );
        if !self.root.is_empty() && !(self.access == Access::All && self.root == "/") {
            crate::policy::check_path(&self.root)?;
        }
        for line in &self.allow {
            ensure!(
                crate::policy::templates().contains(&line.as_str())
                    || crate::policy::classify(line).is_ok(),
                "自动批准仅支持已识别的命令模板"
            );
        }
        Ok(())
    }
}

// Audit retention runs on startup and every 100 writes on the app's sole writer.
pub const AUDIT_RETENTION_DAYS: u64 = 30;
pub const AUDIT_MAX_ROWS: u64 = 50_000;
const AUDIT_PRUNE_INTERVAL: i64 = 100;

pub struct Store {
    pub db: Connection,
}
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA busy_timeout=3000;
            PRAGMA foreign_keys=ON;",
        )?;
        if db.path().is_some_and(|path| !path.is_empty()) {
            let mode: String = db.query_row("PRAGMA main.journal_mode=WAL", [], |r| r.get(0))?;
            if mode != "wal" {
                eprintln!(
                    "SQLite WAL unavailable for {}; journal mode is {mode}",
                    path.display()
                );
            }
            db.execute_batch("PRAGMA main.synchronous=FULL;")?;
        }
        db.execute_batch("
            CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL DEFAULT '');
            CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS session_counts(day TEXT PRIMARY KEY, remote INTEGER NOT NULL, local INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, ts INTEGER,device TEXT,action TEXT,result TEXT);
            CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts);")?;
        let store = Self { db };
        store.migrate_groups()?;
        store.cleanup_orphans()?;
        store.init_audit()?;
        Ok(store)
    }

    fn cleanup_orphans(&self) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM unselected WHERE device NOT IN (SELECT id FROM devices)",
            [],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn checkpoint(&self, exiting: bool) -> Result<()> {
        ensure!(self.db.is_autocommit(), "数据库事务期间无法执行检查点");
        let sql = if exiting {
            "PRAGMA main.wal_checkpoint(TRUNCATE)"
        } else {
            "PRAGMA main.wal_checkpoint(PASSIVE)"
        };
        let (busy, log, checkpointed): (i64, i64, i64) = self
            .db
            .query_row(sql, [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        if busy != 0 || log > checkpointed {
            // TRUNCATE already waits up to busy_timeout; PASSIVE never waits for readers.
            eprintln!(
                "SQLite checkpoint incomplete (busy={busy}, log={log}, checkpointed={checkpointed})"
            );
        }
        Ok(())
    }

    fn expire_audit(conn: &Connection) -> Result<()> {
        let cutoff = now().saturating_sub(AUDIT_RETENTION_DAYS * 24 * 3600);
        conn.execute("DELETE FROM audit WHERE ts < ?1", params![cutoff])?;
        Ok(())
    }

    fn init_audit(&self) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        Self::expire_audit(&tx)?;
        tx.execute(
            "DELETE FROM audit WHERE id <= (SELECT id FROM audit ORDER BY id DESC LIMIT 1 OFFSET ?1)",
            params![AUDIT_MAX_ROWS as i64],
        )?;
        tx.execute_batch(
            "CREATE TEMP TABLE audit_counts(rows INTEGER NOT NULL, writes INTEGER NOT NULL);
            INSERT INTO audit_counts SELECT count(*), 0 FROM main.audit;
            CREATE TEMP TRIGGER audit_insert AFTER INSERT ON main.audit BEGIN
                UPDATE audit_counts SET rows=rows+1, writes=writes+1;
            END;
            CREATE TEMP TRIGGER audit_delete AFTER DELETE ON main.audit BEGIN
                UPDATE audit_counts SET rows=rows-1;
            END;",
        )?;
        tx.commit()?;
        Ok(())
    }

    fn prune_audit(&self) -> Result<()> {
        Self::expire_audit(&self.db)?;
        let rows: i64 = self
            .db
            .query_row("SELECT rows FROM temp.audit_counts", [], |r| r.get(0))?;
        let excess = rows - AUDIT_MAX_ROWS as i64;
        if excess > 0 {
            self.db.execute(
                "DELETE FROM audit WHERE id <= (SELECT id FROM audit ORDER BY id ASC LIMIT 1 OFFSET ?1)",
                [excess - 1],
            )?;
        }
        self.db
            .execute("UPDATE temp.audit_counts SET writes=0", [])?;
        Ok(())
    }

    pub fn remove_device(&self, id: &str) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        tx.execute("DELETE FROM unselected WHERE device=?", [id])?;
        tx.execute("DELETE FROM devices WHERE id=?", [id])?;
        tx.commit()?;
        Ok(())
    }
    pub fn get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM settings WHERE key=?", [key], |row| {
                row.get(0)
            })
            .optional()?)
    }
    pub fn put(&self, key: &str, val: &str) -> Result<()> {
        self.db
            .execute("INSERT OR REPLACE INTO settings VALUES(?,?)", [key, val])?;
        Ok(())
    }
    pub fn devices(&self) -> Result<Vec<Device>> {
        let mut stmt = self.db.prepare("SELECT data FROM devices WHERE id NOT IN (SELECT device FROM unselected) ORDER BY rowid")?;
        let values = stmt.query_map([], |row| row.get::<_, String>(0))?;
        values.map(|result| parse_device(&result?)).collect()
    }
    pub fn device(&self, id: &str) -> Result<(Device, String)> {
        let (data, secret): (String, String) =
            self.db
                .query_row("SELECT data,secret FROM devices WHERE id=? AND id NOT IN (SELECT device FROM unselected)", [id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?;
        Ok((parse_device(&data)?, secret))
    }
    pub fn save(&self, mut dev: Device, password: Option<String>) -> Result<Device> {
        let password = password.map(Zeroizing::new);
        dev.validate()?;
        self.require_group(&dev.group)?;
        let mut secret = if dev.id.is_empty() {
            dev.id = uid();
            String::new()
        } else {
            let (old, secret) = self.device(&dev.id)?;
            if !old.same_connection(&dev) {
                String::new()
            } else {
                secret
            }
        };
        if let Some(password) = password {
            ensure!(!password.contains(['\0', '\r', '\n']), "密码不能包含换行");
            ensure!(
                password.is_empty() || dev.auth != Auth::Agent,
                "SSH Agent 无需密码"
            );
            secret = if password.is_empty() {
                String::new()
            } else {
                protect(&password, true)?
            };
        }
        dev.saved = !secret.is_empty();
        ensure!(
            dev.auth != Auth::Password || dev.saved,
            "请输入登录密码，修改连接地址后需要重新输入"
        );
        self.db.execute("INSERT INTO devices VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,secret=excluded.secret",
            params![dev.id,serde_json::to_string(&dev)?,secret])?;
        Ok(dev)
    }

    fn migrate_groups(&self) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS device_groups(id TEXT PRIMARY KEY,name TEXT NOT NULL COLLATE NOCASE,parent TEXT NOT NULL,UNIQUE(parent,name));
            CREATE TABLE IF NOT EXISTS unselected(device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, alias TEXT NOT NULL COLLATE NOCASE);")?;
        if self.get("group_version")?.is_none() {
            let mut legacy = HashMap::new();
            for mut dev in self.devices()? {
                let old_group = std::mem::take(&mut dev.group);
                let defaults = Device {
                    id: dev.id.clone(),
                    name: dev.host.clone(),
                    host: dev.host.clone(),
                    ..Device::default()
                };
                if old_group == "SSH Config" && dev == defaults {
                    tx.execute(
                        "INSERT INTO unselected VALUES(?,?)",
                        params![dev.id, dev.host],
                    )?;
                } else if !old_group.is_empty() && old_group != "我的设备" {
                    let key = old_group.to_ascii_lowercase();
                    if !legacy.contains_key(&key) {
                        let id = uid();
                        tx.execute(
                            "INSERT INTO device_groups VALUES(?,?,'')",
                            params![id, old_group],
                        )?;
                        legacy.insert(key.clone(), id);
                    }
                    dev.group = legacy[&key].clone();
                }
                self.update_data(&dev)?;
            }
            self.put("group_version", "1")?;
        }
        tx.commit()?;
        Ok(())
    }
    fn update_data(&self, dev: &Device) -> Result<()> {
        self.db.execute(
            "UPDATE devices SET data=? WHERE id=?",
            params![serde_json::to_string(dev)?, dev.id],
        )?;
        Ok(())
    }
    pub fn groups(&self) -> Result<Vec<Group>> {
        let mut stmt = self
            .db
            .prepare("SELECT id,name,parent FROM device_groups ORDER BY rowid")?;
        Ok(stmt
            .query_map([], |row| {
                Ok(Group {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    parent: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }
    fn require_group(&self, id: &str) -> Result<()> {
        ensure!(
            id.is_empty()
                || self
                    .db
                    .prepare("SELECT 1 FROM device_groups WHERE id=?")?
                    .exists([id])?,
            "设备组已不存在"
        );
        Ok(())
    }
    pub fn save_group(&self, mut group: Group) -> Result<Group> {
        group.name = group.name.trim().to_owned();
        ensure!(
            !group.name.is_empty()
                && group.name.chars().count() <= 48
                && !group.name.chars().any(char::is_control),
            "请输入 1 到 48 个字符的组名"
        );
        let groups = self.groups()?;
        let mut ancestor = group.parent.as_str();
        while !ancestor.is_empty() {
            ensure!(ancestor != group.id, "不能将设备组移动到自身或子组");
            ancestor = &groups
                .iter()
                .find(|g| g.id == ancestor)
                .ok_or_else(|| anyhow::anyhow!("上级组已不存在"))?
                .parent;
        }
        if group.id.is_empty() {
            group.id = uid()
        } else {
            self.require_group(&group.id)?;
        }
        ensure!(
            !groups.iter().any(|g| g.id != group.id
                && g.parent == group.parent
                && g.name.eq_ignore_ascii_case(&group.name)),
            "同级已有同名设备组"
        );
        self.db.execute("INSERT INTO device_groups VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,parent=excluded.parent",
             params![group.id,group.name,group.parent])?;
        Ok(group)
    }
    pub fn remove_group(&self, id: &str) -> Result<String> {
        let tx = self.db.unchecked_transaction()?;
        let parent: String =
            self.db
                .query_row("SELECT parent FROM device_groups WHERE id=?", [id], |row| {
                    row.get(0)
                })?;
        self.db
            .execute("DELETE FROM device_groups WHERE id=?", [id])?;
        self.db
            .execute(
                "UPDATE device_groups SET parent=? WHERE parent=?",
                params![parent, id],
            )
            .map_err(|_| anyhow::anyhow!("上级已有同名子组，请先重命名再移除"))?;
        for mut dev in self.devices()?.into_iter().filter(|d| d.group == id) {
            dev.group = parent.clone();
            self.update_data(&dev)?;
        }
        tx.commit()?;
        Ok(parent)
    }
    pub fn organize(
        &self,
        ids: &[String],
        destination: Option<&str>,
        favorite: Option<bool>,
    ) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        if let Some(group) = destination {
            self.require_group(group)?;
        }
        for id in ids {
            let (mut dev, _) = self.device(id)?;
            if let Some(group) = destination {
                dev.group = group.to_string();
            }
            if let Some(value) = favorite {
                dev.favorite = value;
            }
            self.update_data(&dev)?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn scan_aliases() -> Result<Vec<String>> {
        let dir = dirs::home_dir().context("找不到用户目录")?.join(".ssh");
        let mut aliases = vec![];
        read_hosts(&dir.join("config"), &dir, &mut aliases, 0)?;
        Ok(aliases)
    }
    pub fn filter_aliases(&self, mut raw: Vec<String>) -> Result<Vec<String>> {
        let mut seen: HashSet<_> = self
            .devices()?
            .into_iter()
            .map(|dev| dev.host.to_ascii_lowercase())
            .collect();
        raw.retain(|name| seen.insert(name.to_ascii_lowercase()));
        Ok(raw)
    }
    pub fn aliases(&self) -> Result<Vec<String>> {
        self.filter_aliases(Self::scan_aliases()?)
    }
    pub fn import(&self, selected: Vec<String>, group: &str) -> Result<Vec<Device>> {
        self.import_scanned(selected, group, Self::scan_aliases()?)
    }
    pub fn import_scanned(
        &self,
        selected: Vec<String>,
        group: &str,
        raw: Vec<String>,
    ) -> Result<Vec<Device>> {
        let available: HashSet<_> = self.filter_aliases(raw)?.into_iter().collect();
        ensure!(!selected.is_empty(), "请勾选设备");
        ensure!(
            selected.iter().all(|name| available.contains(name)),
            "设备已添加或配置已变化，请重新选择"
        );
        self.import_selected(selected, group)
    }
    fn import_selected(&self, selected: Vec<String>, group: &str) -> Result<Vec<Device>> {
        self.require_group(group)?;
        let tx = self.db.unchecked_transaction()?;
        let mut seen = HashSet::new();
        let mut added = vec![];
        for host in selected {
            if !seen.insert(host.to_ascii_lowercase()) {
                continue;
            }
            let id: Option<String> = self
                .db
                .query_row(
                    "SELECT device FROM unselected WHERE alias=?",
                    [&host],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(id) = &id {
                self.db
                    .execute("DELETE FROM unselected WHERE device=?", [id])?;
            }
            let dev = Device {
                id: id.unwrap_or_default(),
                name: host.clone(),
                host,
                group: group.to_owned(),
                ..Default::default()
            };
            added.push(self.save(dev, None)?);
        }
        tx.commit()?;
        Ok(added)
    }
    pub fn session_opened(&self, remote: bool) -> Result<()> {
        self.db.execute("INSERT INTO session_counts VALUES(date('now','localtime'),?,?) ON CONFLICT(day) DO UPDATE SET remote=remote+excluded.remote,local=local+excluded.local",params![remote,!remote])?;
        Ok(())
    }
    pub fn activity(&self) -> Result<Vec<Value>> {
        let mut stmt=self.db.prepare("WITH RECURSIVE dates(day) AS (SELECT date('now','localtime','-6 days') UNION ALL SELECT date(day,'+1 day') FROM dates WHERE day<date('now','localtime'))
            SELECT dates.day,ifnull(remote,0),ifnull(local,0) FROM dates LEFT JOIN session_counts USING(day) ORDER BY dates.day")?;
        Ok(stmt.query_map([],|row| Ok(json!({"day":row.get::<_,String>(0)?,"remote":row.get::<_,u64>(1)?,"local":row.get::<_,u64>(2)?})))?.collect::<rusqlite::Result<_>>()?)
    }
    pub fn log(&self, dev: &str, action: &str, result: &str) -> Result<()> {
        // SAVEPOINT keeps INSERT + retention prune atomic both on its own and
        // when the caller already opened a transaction (e.g. backup merge).
        self.db.execute_batch("SAVEPOINT terntty_audit")?;
        let write = (|| -> Result<()> {
            self.db.execute(
                "INSERT INTO audit(ts,device,action,result) VALUES(?,?,?,?)",
                params![now(), dev, action, result],
            )?;
            let writes: i64 =
                self.db
                    .query_row("SELECT writes FROM temp.audit_counts", [], |r| r.get(0))?;
            if writes >= AUDIT_PRUNE_INTERVAL {
                self.prune_audit()?;
            }
            self.db.execute_batch("RELEASE SAVEPOINT terntty_audit")?;
            Ok(())
        })();
        if write.is_err() {
            let _ = self.db.execute_batch(
                "ROLLBACK TO SAVEPOINT terntty_audit; RELEASE SAVEPOINT terntty_audit",
            );
        }
        write
    }
    pub fn history(&self) -> Result<Value> {
        let mut stmt = self
            .db
            .prepare("SELECT ts,device,action,result FROM audit ORDER BY id DESC LIMIT 300")?;
        let rows = stmt.query_map([], |row| {
            Ok(
                json!({"ts":row.get::<_,u64>(0)?,"device":row.get::<_,String>(1)?,
            "action":row.get::<_,String>(2)?,"result":row.get::<_,String>(3)?}),
            )
        })?;
        Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
    }
}

fn parse_device(raw: &str) -> Result<Device> {
    let val: Value = serde_json::from_str(raw)?;
    let has_ui_access = val.get("ui_access").is_some();
    let mut dev: Device = serde_json::from_value(val)?;
    if !has_ui_access {
        dev.ui_access = match dev.access {
            Access::All => UiAccess::All,
            Access::Write | Access::Read | Access::Off => UiAccess::Write,
        };
    }
    Ok(dev)
}

fn read_hosts(file: &Path, dir: &Path, aliases: &mut Vec<String>, depth: u8) -> Result<()> {
    if depth > 4 || !file.is_file() {
        return Ok(());
    }
    if fs::metadata(file)?.len() > 2_000_000 {
        bail!("配置文件过大")
    }
    let text = fs::read_to_string(file)?;
    for line in text.trim_start_matches('\u{feff}').lines() {
        let mut words = line
            .split('#')
            .next()
            .unwrap_or("")
            .split([' ', '\t', '='])
            .filter(|s| !s.is_empty());
        let Some(kind) = words.next() else { continue };
        if kind.eq_ignore_ascii_case("Host") {
            for alias in words
                .map(|word| word.trim_matches('"'))
                .filter(|alias| identifier(alias))
            {
                aliases.push(alias.into());
            }
        } else if kind.eq_ignore_ascii_case("Include") {
            for entry in words {
                let path = PathBuf::from(entry.trim_matches('"').trim_start_matches("~/.ssh/"));
                if path.is_absolute() || entry.contains("..") {
                    continue;
                }
                let path = dir.join(path);
                if let Some(pattern) = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .and_then(|s| s.strip_prefix('*'))
                {
                    if let Ok(files) = fs::read_dir(path.parent().unwrap_or(dir)) {
                        for sub in files
                            .flatten()
                            .filter(|s| s.file_name().to_string_lossy().ends_with(pattern))
                        {
                            read_hosts(&sub.path(), dir, aliases, depth + 1)?;
                        }
                    }
                } else {
                    read_hosts(&path, dir, aliases, depth + 1)?
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn group(store: &Store, name: &str, parent: &str) -> Result<Group> {
        store.save_group(Group {
            id: String::new(),
            name: name.into(),
            parent: parent.into(),
        })
    }

    #[test]
    fn migrate_legacy_and_choose_aliases() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("old.db");
        let db = Connection::open(&path)?;
        db.execute("CREATE TABLE devices(id TEXT PRIMARY KEY,data TEXT NOT NULL,secret TEXT NOT NULL DEFAULT '')",[])?;
        for (id, favorite) in [("a", false), ("b", true), ("c", false)] {
            db.execute(
                "INSERT INTO devices(id,data) VALUES(?,?)",
                params![
                    id,
                    json!({"host":id,"name":id,"id":id,"group":"SSH Config","favorite":favorite})
                        .to_string()
                ],
            )?;
        }
        drop(db);
        let store = Store::open(&path)?;
        assert_eq!(store.devices()?.len(), 1);
        assert!(store.device("a").is_err());
        assert!(store.device("b")?.0.favorite);
        let result = store.import_selected(vec!["a".into(), "A".into()], "")?;
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "a");
        drop(store);
        let reopened = Store::open(&path)?;
        assert_eq!(reopened.devices()?.len(), 2);
        assert!(reopened.device("c").is_err());
        Ok(())
    }

    #[test]
    fn nesting_move_and_remove_preserve_device() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        let parent = group(&store, "客户", "")?;
        let child = group(&store, "华东", &parent.id)?;
        let leaf = group(&store, "开发", &child.id)?;
        assert!(
            store
                .save_group(Group {
                    id: parent.id.clone(),
                    parent: leaf.id.clone(),
                    name: "循环".into()
                })
                .is_err()
        );
        let dev = store.save(
            Device {
                name: "test".into(),
                host: "example".into(),
                access: Access::Read,
                ..Default::default()
            },
            None,
        )?;
        store.organize(std::slice::from_ref(&dev.id), Some(&child.id), None)?;
        let conflict = group(&store, "开发", &parent.id)?;
        assert!(store.remove_group(&child.id).is_err());
        assert_eq!(store.device(&dev.id)?.0.group, child.id);
        store.remove_group(&conflict.id)?;
        store.remove_group(&child.id)?;
        let updated = store.device(&dev.id)?.0;
        assert_eq!(updated.group, parent.id);
        assert_eq!(updated.access, Access::Read);
        assert_eq!(
            store
                .groups()?
                .iter()
                .find(|g| g.id == leaf.id)
                .unwrap()
                .parent,
            parent.id
        );
        Ok(())
    }

    #[test]
    fn credentials_are_scoped_to_login_mode() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        let mut dev = Device {
            name: "sample".into(),
            host: "example".into(),
            user: "user".into(),
            port: 22,
            auth: Auth::Password,
            ..Default::default()
        };
        assert!(store.save(dev.clone(), None).is_err());
        dev = store.save(dev, Some("sample value".into()))?;
        assert!(dev.saved);
        let (_, cipher) = store.device(&dev.id)?;
        assert_eq!(*Zeroizing::new(protect(&cipher, false)?), "sample value");
        assert!(protect("invalid stored credential", false).is_err());
        dev.auth = Auth::Key;
        assert!(store.save(dev.clone(), None).is_err());
        dev.key = "sample".into();
        dev = store.save(dev, None)?;
        assert!(!dev.saved);
        assert!(store.device(&dev.id)?.1.is_empty());
        store.session_opened(true)?;
        store.session_opened(false)?;
        assert_eq!(store.activity()?.len(), 7);
        assert_eq!(store.activity()?[6]["remote"], 1);
        Ok(())
    }

    #[test]
    fn foreign_keys_enabled_and_delete_cleans_unselected_and_orphans() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        let enabled: i64 = store
            .db
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;
        assert_eq!(enabled, 1, "PRAGMA foreign_keys must be ON");

        // Inserting an unselected row referencing a missing device must fail.
        assert!(
            store
                .db
                .execute("INSERT INTO unselected VALUES('ghost','ghost')", [])
                .is_err()
        );

        let dev = store.save(
            Device {
                name: "keep".into(),
                host: "keep.example".into(),
                ..Default::default()
            },
            None,
        )?;
        store.db.execute(
            "INSERT INTO unselected(device, alias) VALUES(?, ?)",
            params![dev.id, "keep-alias"],
        )?;
        store.remove_device(&dev.id)?;
        assert_eq!(
            store.db.query_row(
                "SELECT count(*) FROM unselected WHERE device=?",
                [&dev.id],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        assert!(store.device(&dev.id).is_err());
        assert_eq!(store.devices()?.len(), 0);

        // Simulate legacy database with pre-existing orphans created while FK was OFF.
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("legacy-orphan.db");
        {
            let raw = Connection::open(&path)?;
            raw.execute_batch("PRAGMA foreign_keys=OFF;
                CREATE TABLE devices(id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL DEFAULT '');
                CREATE TABLE unselected(device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, alias TEXT NOT NULL COLLATE NOCASE);")?;
            raw.execute(
                "INSERT INTO unselected VALUES('orphan-id','orphan-host')",
                [],
            )?;
        }
        let opened = Store::open(&path)?;
        assert_eq!(
            opened
                .db
                .query_row("SELECT count(*) FROM unselected", [], |r| r
                    .get::<_, i64>(0))?,
            0,
            "legacy orphan unselected rows must be cleaned on open"
        );
        Ok(())
    }

    #[test]
    fn audit_prunes_at_startup_and_every_hundred_writes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("audit.sqlite");
        let cutoff = now() - AUDIT_RETENTION_DAYS * 24 * 3600;
        {
            let db = Store::open(&path)?;
            db.db.execute(
                "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?1)
                 INSERT INTO audit(id,ts,device) SELECT n*11,?2,'seed' FROM seq",
                params![AUDIT_MAX_ROWS + 2, now()],
            )?;
            db.db.execute(
                "INSERT INTO audit(ts,device) VALUES(?1,'expired')",
                [cutoff - 5],
            )?;
        }
        let store = Store::open(&path)?;
        let isolated = Store::open(Path::new(":memory:"))?;
        let stats = |db: &Store| -> Result<(i64, i64, i64)> {
            Ok(db.db.query_row(
                "SELECT count(*), coalesce(min(id),0), (SELECT writes FROM temp.audit_counts) FROM audit",
                [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        };
        let cap = AUDIT_MAX_ROWS as i64;
        assert_eq!(stats(&store)?, (cap, 33, 0));
        let plan: String = store.db.query_row(
            "EXPLAIN QUERY PLAN DELETE FROM audit WHERE ts < ?1",
            [cutoff],
            |row| row.get(3),
        )?;
        assert!(plan.contains("idx_audit_ts"), "{plan}");
        let prune_plan: String = store.db.query_row(
            "EXPLAIN QUERY PLAN DELETE FROM audit WHERE id <= (SELECT id FROM audit ORDER BY id ASC LIMIT 1 OFFSET 99)",
            [], |row| row.get(3),
        )?;
        assert!(
            prune_plan.contains("USING INTEGER PRIMARY KEY"),
            "{prune_plan}"
        );
        store.db.execute(
            "INSERT INTO audit(ts,device) VALUES(?1,'expired')",
            [cutoff - 5],
        )?;
        let started = std::time::Instant::now();
        for _ in 0..98 {
            store.log("test", "test", "ok")?;
        }
        eprintln!(
            "98 steady writes at 50,000 audit rows: {:?}",
            started.elapsed()
        );
        isolated.log("independent", "test", "ok")?;
        assert_eq!(stats(&store)?, (cap + 99, 33, 99));
        assert_eq!(stats(&isolated)?, (1, 1, 1));
        let tx = store.db.unchecked_transaction()?;
        store.log("rolled-back", "test", "ok")?;
        assert_eq!(stats(&store)?, (cap, 1122, 0));
        tx.rollback()?;
        assert_eq!(stats(&store)?, (cap + 99, 33, 99));

        store.db.execute_batch(
            "CREATE TRIGGER fail_prune BEFORE DELETE ON audit
            WHEN OLD.device='expired' BEGIN SELECT RAISE(FAIL, 'denied'); END;",
        )?;
        assert!(store.log("rejected", "test", "ok").is_err());
        assert_eq!(stats(&store)?, (cap + 99, 33, 99));
        store.db.execute_batch("DROP TRIGGER fail_prune;")?;
        store.log("kept", "test", "ok")?;
        assert_eq!(stats(&store)?, (cap, 1122, 0));
        assert_eq!(
            store.db.query_row(
                "SELECT count(*) FROM audit WHERE device IN ('rejected','rolled-back','expired')",
                [],
                |r| r.get::<_, i64>(0),
            )?,
            0
        );
        Ok(())
    }

    #[test]
    fn audit_exactly_at_limit_and_legacy_table_without_foreign_key() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("legacy.sqlite");
        {
            let db = Connection::open(&path)?;
            db.execute_batch(
                "CREATE TABLE unselected(device TEXT PRIMARY KEY, alias TEXT NOT NULL);
                INSERT INTO unselected VALUES('orphan','unused');",
            )?;
        }
        let store = Store::open(&path)?;
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM unselected", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        let dev = store.save(
            Device {
                name: "legacy".into(),
                host: "legacy.example".into(),
                ..Default::default()
            },
            None,
        )?;
        store
            .db
            .execute("INSERT INTO unselected VALUES(?,'legacy')", [&dev.id])?;
        store.remove_device(&dev.id)?;
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM unselected", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        store.db.execute(
            "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?1)
             INSERT INTO audit(id,ts) SELECT n,?2 FROM seq",
            params![AUDIT_MAX_ROWS - 100, now()],
        )?;
        drop(store);
        let store = Store::open(&path)?;
        for _ in 0..100 {
            store.log("test", "test", "ok")?;
        }
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM audit", [], |r| r.get::<_, u64>(0))?,
            AUDIT_MAX_ROWS
        );
        assert_eq!(
            store
                .db
                .query_row("SELECT min(id) FROM audit", [], |r| r.get::<_, u64>(0))?,
            1
        );
        Ok(())
    }

    #[test]
    fn wal_checkpoint_with_reader_and_reopen() -> Result<()> {
        let memory = Store::open(Path::new(":memory:"))?;
        assert_eq!(
            memory
                .db
                .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))?,
            "memory"
        );
        memory.checkpoint(false)?;
        let temp = tempfile::tempdir()?;
        let path = temp.path().join("wal.sqlite");
        let store = Store::open(&path)?;
        assert_eq!(
            store
                .db
                .query_row("PRAGMA journal_mode", [], |r| r.get::<_, String>(0))?,
            "wal"
        );
        assert_eq!(
            store
                .db
                .query_row("PRAGMA synchronous", [], |r| r.get::<_, i64>(0))?,
            2
        );
        store.put("recent-write", "one")?;
        let reader = Connection::open(&path)?;
        reader.execute_batch("BEGIN; SELECT * FROM settings;")?;
        store.put("recent-write", "two")?;
        store.checkpoint(false)?;
        store.db.busy_timeout(std::time::Duration::ZERO)?;
        let (busy, _, _): (i64, i64, i64) =
            store
                .db
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?;
        assert_eq!(busy, 1);
        store.checkpoint(true)?;
        reader.execute_batch("ROLLBACK;")?;
        store.checkpoint(true)?;
        drop(reader);
        drop(store);
        assert_eq!(
            Store::open(&path)?.get("recent-write")?.as_deref(),
            Some("two")
        );
        Ok(())
    }

    #[test]
    fn scanned_import_rechecks_config_devices_and_groups() -> Result<()> {
        let db = Store::open(Path::new(":memory:"))?;
        let temp = tempfile::tempdir()?;
        let config = temp.path().join("config");
        let scan = || -> Result<Vec<String>> {
            let mut aliases = vec![];
            read_hosts(&config, temp.path(), &mut aliases, 0)?;
            Ok(aliases)
        };
        fs::write(&config, "Host sample backup BACKUP")?;
        assert_eq!(db.filter_aliases(scan()?)?, ["sample", "backup"]);
        fs::write(&config, "Host backup third")?;
        assert!(
            db.import_scanned(vec!["sample".into()], "", scan()?)
                .is_err()
        );
        let selected = vec!["backup".into(), "backup".into()];
        assert!(
            db.import_scanned(selected.clone(), "deleted-group", scan()?)
                .is_err()
        );
        assert_eq!(db.import_scanned(selected.clone(), "", scan()?)?.len(), 1);
        assert!(db.import_scanned(selected, "", scan()?).is_err());
        Ok(())
    }

    #[test]
    fn audit_savepoint_failure_rolls_back_without_partial_writes() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        store.log("before", "ok", "ok")?;
        // Force failure mid-log via a temporary trigger on insert of a specific device.
        store.db.execute_batch(
            "CREATE TRIGGER fail_audit BEFORE INSERT ON audit WHEN NEW.device='boom' BEGIN SELECT RAISE(FAIL, 'denied'); END",
        )?;
        assert!(store.log("boom", "bad", "bad").is_err());
        let total: i64 =
            store
                .db
                .query_row("SELECT count(*) FROM audit WHERE device='boom'", [], |r| {
                    r.get(0)
                })?;
        assert_eq!(total, 0);
        // Subsequent writes still work (no dangling savepoint / transaction state).
        store.log("after", "ok", "ok")?;
        assert_eq!(
            store
                .db
                .query_row("SELECT count(*) FROM audit", [], |r| r.get::<_, i64>(0))?,
            2
        );
        Ok(())
    }

    #[test]
    fn ui_access_migrates_legacy_and_decouples_from_mcp() -> Result<()> {
        let store = Store::open(Path::new(":memory:"))?;
        for (id, access) in [
            ("legacy-all", "all"),
            ("legacy-write", "write"),
            ("legacy-read", "read"),
            ("legacy-off", "off"),
        ] {
            store.db.execute(
                "INSERT INTO devices(id,data,secret) VALUES(?,?, '')",
                params![
                    id,
                    json!({
                        "id": id,
                        "name": id,
                        "host": "example.test",
                        "access": access,
                    })
                    .to_string()
                ],
            )?;
        }
        let by_id = |id: &str| store.device(id).map(|(d, _)| d);
        assert_eq!(by_id("legacy-all")?.ui_access, UiAccess::All);
        assert_eq!(by_id("legacy-write")?.ui_access, UiAccess::Write);
        assert_eq!(by_id("legacy-read")?.ui_access, UiAccess::Write);
        assert_eq!(by_id("legacy-off")?.ui_access, UiAccess::Write);

        // Decoupled combinations round-trip without cross-contamination.
        let ui_only = store.save(
            Device {
                name: "ui-only".into(),
                host: "ui.example".into(),
                access: Access::Off,
                ui_access: UiAccess::All,
                ..Default::default()
            },
            None,
        )?;
        let loaded_ui = store.device(&ui_only.id)?.0;
        assert_eq!(loaded_ui.access, Access::Off);
        assert_eq!(loaded_ui.ui_access, UiAccess::All);

        let mcp_only = store.save(
            Device {
                name: "mcp-only".into(),
                host: "mcp.example".into(),
                access: Access::All,
                ui_access: UiAccess::Read,
                ..Default::default()
            },
            None,
        )?;
        let loaded_mcp = store.device(&mcp_only.id)?.0;
        assert_eq!(loaded_mcp.access, Access::All);
        assert_eq!(loaded_mcp.ui_access, UiAccess::Read);
        Ok(())
    }
}

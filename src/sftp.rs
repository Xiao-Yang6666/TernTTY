use crate::{
    policy::{self, Action, FileQuery},
    ssh,
    store::{Device, uid},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{collections::HashMap, fmt, path::Path, time::Duration};
use tokio::{
    fs::File,
    io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};

pub const TEXT_LIMIT: usize = 2 * 1024 * 1024;
pub fn text_revision(text: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .encode(ring::digest::digest(&ring::digest::SHA256, text.as_bytes()))
}
const BLOCK: usize = 32768;
pub(crate) const FILE: u32 = 0o100000;
pub(crate) const DIR: u32 = 0o040000;
const LINK: u32 = 0o120000;
const READ: u8 = 5;
const WRITE: u8 = 6;
const STATUS: u8 = 101;
const HANDLE: u8 = 102;
const DATA: u8 = 103;
const NAME: u8 = 104;
const ATTRS: u8 = 105;
const NO_SUCH_FILE: u32 = 2;
const QUERY_SCAN_LIMIT: usize = 4 * 1024 * 1024;
const QUERY_OUTPUT_LIMIT: usize = 64 * 1024;
const GREP_MATCH_LIMIT: usize = 200;

#[derive(Debug)]
struct SftpStatus(u32);

impl fmt::Display for SftpStatus {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "远端操作失败（SFTP 状态码 {}）", self.0)
    }
}

impl std::error::Error for SftpStatus {}

fn missing_file(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref::<SftpStatus>(),
        Some(SftpStatus(NO_SUCH_FILE))
    )
}

fn number(buf: &mut Vec<u8>, v: u32) {
    buf.extend(v.to_be_bytes());
}
fn string(buf: &mut Vec<u8>, data: &[u8]) {
    number(buf, data.len() as u32);
    buf.extend(data);
}
struct Packet {
    kind: u8,
    data: Vec<u8>,
    pos: usize,
}
impl Packet {
    fn take(&mut self, n: usize) -> Result<&[u8]> {
        let start = self.pos;
        self.pos += n;
        self.data.get(start..self.pos).context("SFTP 响应不完整")
    }
    fn int(&mut self) -> Result<u32> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into()?))
    }
    fn bytes(&mut self) -> Result<Vec<u8>> {
        let len = self.int()? as usize;
        Ok(self.take(len)?.to_vec())
    }
    fn text(&mut self) -> Result<String> {
        Ok(String::from_utf8(self.bytes()?)?)
    }
    fn attrs(&mut self) -> Result<(u64, u32, u32)> {
        let attrs = self.full_attrs()?;
        Ok((
            attrs.size.unwrap_or_default(),
            attrs.mode,
            attrs.mtime.unwrap_or_default(),
        ))
    }
    fn full_attrs(&mut self) -> Result<Attrs> {
        let flags = self.int()?;
        let mut out = Attrs::default();
        if flags & 1 != 0 {
            out.size = Some(u64::from_be_bytes(self.take(8)?.try_into()?));
        }
        if flags & 2 != 0 {
            self.take(8)?;
        }
        if flags & 4 != 0 {
            out.mode = self.int()?;
        }
        if flags & 8 != 0 {
            self.int()?;
            out.mtime = Some(self.int()?);
        }
        if flags & 0x80000000 != 0 {
            for _ in 0..self.int()? {
                self.bytes()?;
                self.bytes()?;
            }
        }
        Ok(out)
    }
    fn check(&mut self, expected: u8) -> Result<bool> {
        if self.kind == STATUS {
            let code = self.int()?;
            if code == 1 && matches!(expected, DATA | NAME) {
                return Ok(false);
            }
            if code != 0 {
                return Err(SftpStatus(code).into());
            }
        }
        ensure!(self.kind == expected, "SFTP 响应类型异常");
        Ok(true)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Attrs {
    size: Option<u64>,
    mode: u32,
    mtime: Option<u32>,
}
impl Attrs {
    fn is_file(&self) -> bool {
        self.mode & 0o170000 == FILE
    }

    fn is_dir(&self) -> bool {
        self.mode & 0o170000 == DIR
    }

    fn matches_open_handle(&self, path: &Self) -> bool {
        let (Some(handle_time), Some(path_time)) = (self.mtime, path.mtime) else {
            return false;
        };
        // SFTP v3 has no stable file ID. A live log may grow after FSTAT.
        self.is_file()
            && path.is_file()
            && (handle_time == path_time
                || (path_time
                    .checked_sub(handle_time)
                    .is_some_and(|dt| (1..=5).contains(&dt))
                    && matches!((self.size, path.size), (Some(before), Some(after)) if after >= before)))
    }
}

struct TemporaryUpload {
    path: String,
    parent: String,
}

struct OpenFile {
    prefix: Vec<u8>,
    path: String,
    attrs: Option<Attrs>,
}

// Abstracts stdin/stdout so tests can drive a mock SFTP server over duplex pipes.
trait ByteSink: Send {
    fn write_bytes<'a>(
        &'a mut self,
        data: &'a [u8],
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
    fn flush_bytes<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
}
trait ByteSource: Send {
    fn read_exact_bytes<'a>(
        &'a mut self,
        buf: &'a mut [u8],
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
}
impl<T: AsyncWrite + Unpin + Send> ByteSink for T {
    fn write_bytes<'a>(
        &'a mut self,
        data: &'a [u8],
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            AsyncWriteExt::write_all(self, data)
                .await
                .map_err(Into::into)
        })
    }
    fn flush_bytes<'a>(
        &'a mut self,
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move { AsyncWriteExt::flush(self).await.map_err(Into::into) })
    }
}
impl<T: AsyncRead + Unpin + Send> ByteSource for T {
    fn read_exact_bytes<'a>(
        &'a mut self,
        buf: &'a mut [u8],
    ) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            AsyncReadExt::read_exact(self, buf)
                .await
                .map(|_| ())
                .map_err(Into::into)
        })
    }
}
struct ChannelIo {
    input: Box<dyn ByteSink>,
    output: Box<dyn ByteSource>,
}
impl ChannelIo {
    fn new(input: impl ByteSink + 'static, output: impl ByteSource + 'static) -> Self {
        Self {
            input: Box::new(input),
            output: Box::new(output),
        }
    }
}

fn connection_hint(detail: &str, timed_out: bool) -> &'static str {
    let msg = detail.to_ascii_lowercase();
    if msg.contains("host key") || msg.contains("host identification has changed") {
        "无法验证设备指纹，请先在终端核对主机身份"
    } else if msg.contains("permission denied") {
        "登录被拒绝，请检查用户名和登录方式"
    } else if msg.contains("subsystem request failed") {
        "设备拒绝了 SFTP 请求，请确认已开启文件服务"
    } else if timed_out || msg.contains("timed out") {
        "连接超时，请检查设备和网络后重试"
    } else {
        "无法建立 SFTP 连接"
    }
}

pub struct Sftp {
    _child: Option<ssh::GuardedChild>,
    io: ChannelIo,
    seq: u32,
    retry: Option<(Device, String)>,
    // Configured authorization root from Device (if non-empty), resolved via REALPATH on agent use.
    device_root: Option<String>,
    // None: interactive desktop file manager (user-driven full filesystem browsing).
    // Some(root): canonicalized policy root (MCP agent); every path is realpath-checked.
    scope_root: Option<String>,
    #[cfg(test)]
    pub interrupt_after: Option<usize>,
}
impl Sftp {
    pub async fn connect(dev: &Device, secret: &str) -> Result<Self> {
        let mut cmd = ssh::command(dev, secret, false)?;
        cmd.arg("-s")
            .arg(&dev.host)
            .arg("sftp")
            .stdin(std::process::Stdio::piped());
        let mut child = ssh::spawn(cmd)?;
        let mut stderr = child.stderr.take().unwrap();
        let diagnostics = tokio::spawn(async move {
            let mut text = String::new();
            let _ = (&mut stderr).take(4096).read_to_string(&mut text).await;
            text
        });
        let mut client = Self {
            io: ChannelIo::new(child.stdin.take().unwrap(), child.stdout.take().unwrap()),
            _child: Some(child),
            seq: 0,
            retry: None,
            device_root: policy::files_enabled(dev).then(|| policy::file_root(dev).to_owned()),
            scope_root: None,
            #[cfg(test)]
            interrupt_after: None,
        };
        if let Err(err) = client.request(1, &[], 2).await {
            let msg = timeout(Duration::from_secs(1), diagnostics)
                .await
                .ok()
                .and_then(|v| v.ok())
                .unwrap_or_default();
            let detail = msg.trim();
            let hint = connection_hint(detail, err.is::<tokio::time::error::Elapsed>());
            if detail.is_empty() {
                bail!("{hint}（{err}）")
            }
            bail!("{hint} · {detail}")
        }
        Ok(client)
    }

    pub fn allow_resume(&mut self, dev: &Device, secret: &str) {
        self.retry = Some((dev.clone(), secret.to_owned()));
    }
    pub fn finish_transfer(&mut self) {
        self.retry = None;
    }
    async fn bind_root(&mut self, root: &str) -> Result<()> {
        let resolved = self.realpath(root).await?;
        if root == "/" {
            ensure!(resolved == "/", "文件系统根目录已变化");
        } else {
            check_canonical_root(&resolved)?;
        }
        ensure!(
            self.lstat(&resolved).await?.is_dir(),
            "授权根目录不存在或不是目录"
        );
        if let Some(bound) = &self.scope_root {
            ensure!(*bound == resolved, "设备授权根目录已变化，请重新建立连接");
        } else {
            self.scope_root = Some(resolved);
        }
        Ok(())
    }
    async fn bind_agent_path(&mut self, path: &str, mutating: bool) -> Result<()> {
        let root = self.device_root.clone().context("未设置 MCP 文件根目录")?;
        policy::validate_agent_path(&root, path, mutating)?;
        self.bind_root(&root).await
    }
    async fn realpath(&mut self, path: &str) -> Result<String> {
        ensure!(
            !path.is_empty()
                && path.len() < 1024
                && !path.contains(['\0', '\\'])
                && !path.chars().any(char::is_control),
            "路径无效"
        );
        let mut packet = self.path(16, path, NAME).await?;
        ensure!(packet.int()? == 1, "无法解析远端路径");
        let resolved = packet.text()?;
        ensure!(
            resolved.starts_with('/')
                && resolved.len() < 4096
                && !resolved.contains('\\')
                && !resolved.chars().any(char::is_control),
            "远端返回了无效的真实路径"
        );
        Ok(resolved)
    }
    fn ensure_in_root(&self, resolved: &str) -> Result<()> {
        if let Some(root) = &self.scope_root {
            ensure!(
                policy::is_within_root(root, resolved),
                "路径超出设备授权目录"
            );
            if root != "/" {
                policy::check_components_safe(resolved.split('/').skip(1))?;
            }
        }
        Ok(())
    }
    // Resolve an existing target via SSH_FXP_REALPATH and verify it stays inside the
    // authorized root. (For new targets use `guard_target`, which checks parent realpath.)
    async fn guard_existing(&mut self, path: &str) -> Result<String> {
        let resolved = self.realpath(path).await?;
        self.ensure_in_root(&resolved)?;
        Ok(resolved)
    }
    async fn lstat(&mut self, path: &str) -> Result<Attrs> {
        self.path(7, path, ATTRS).await?.full_attrs()
    }
    async fn guard_target(
        &mut self,
        path: &str,
        overwrite: bool,
    ) -> Result<(String, Option<Attrs>)> {
        let (dir, leaf) = split_parent(path)?;
        if self.scope_root.as_deref() != Some("/") {
            policy::check_components_safe([leaf])?;
        }
        let parent_real = self.guard_existing(dir).await?;
        ensure!(
            self.lstat(&parent_real).await?.is_dir(),
            "真实父路径不是目录"
        );
        let target = format!("{}/{leaf}", parent_real.trim_end_matches('/'));
        self.ensure_in_root(&target)?;
        ensure!(
            self.scope_root.as_ref() != Some(&target),
            "禁止操作授权根目录本身"
        );

        let real = match self.guard_existing(path).await {
            Ok(resolved) => Some(resolved),
            Err(err) if missing_file(&err) => None,
            Err(err) => return Err(err),
        };
        let attrs = match self.lstat(&target).await {
            Ok(attrs) => {
                ensure!(overwrite, "目标已存在");
                ensure!(
                    attrs.is_file() && real.as_ref() == Some(&target),
                    "仅允许替换普通文件"
                );
                Some(attrs)
            }
            Err(err) if missing_file(&err) && !overwrite => {
                // Some servers return a canonical path even when the leaf does not exist.
                ensure!(
                    real.is_none_or(|resolved| resolved == target),
                    "远端路径已变化"
                );
                None
            }
            Err(err) => return Err(err),
        };
        ensure!(
            self.guard_existing(dir).await? == parent_real
                && self.guard_existing(&parent_real).await? == parent_real,
            "远端父路径已变化"
        );
        Ok((target, attrs))
    }
    async fn guard_temp(&mut self, temp: &TemporaryUpload) -> Result<Attrs> {
        if self.scope_root.is_some() {
            ensure!(
                self.guard_existing(&temp.parent).await? == temp.parent
                    && self.lstat(&temp.parent).await?.is_dir(),
                "暂存文件的父路径已变化"
            );
            // This path comes from this upload's successful exclusive OPEN.
            // The hidden leaf is exempt here only, with its parent still scoped.
            ensure!(
                self.realpath(&temp.path).await? == temp.path,
                "暂存路径已变化"
            );
        }
        let attrs = self.lstat(&temp.path).await?;
        ensure!(attrs.is_file(), "暂存路径不是普通文件");
        Ok(attrs)
    }
    async fn handle_attrs(&mut self, handle_prefix: &[u8]) -> Result<Attrs> {
        let mut packet = self.request(8, handle_prefix, ATTRS).await?;
        packet.full_attrs()
    }
    // Open a file and verify the handle actually refers to a regular file whose
    // resolved path (before and after open) stays inside the authorized root.
    // If anything changed in between, close and refuse the handle.
    async fn open_file_guarded(&mut self, path: &str) -> Result<OpenFile> {
        let scoped = self.scope_root.is_some();
        let resolved = if scoped {
            self.guard_existing(path).await?
        } else {
            path.to_owned()
        };
        let prefix = self.handle(&resolved, 1).await?;
        if !scoped {
            return Ok(OpenFile {
                prefix,
                path: resolved,
                attrs: None,
            });
        }
        let verify = async {
            let fattrs = self.handle_attrs(&prefix).await?;
            ensure!(fattrs.is_file(), "仅允许打开普通文件");
            let after_real = self.guard_existing(path).await?;
            ensure!(after_real == resolved, "远端路径已变化");
            let self_real = self.guard_existing(&resolved).await?;
            ensure!(self_real == resolved, "远端真实路径已变化");
            let pattrs = self.lstat(&resolved).await?;
            ensure!(
                fattrs.matches_open_handle(&pattrs),
                "远端文件句柄与目标不一致"
            );
            Ok(fattrs)
        }
        .await;
        match verify {
            Ok(attrs) => Ok(OpenFile {
                prefix,
                path: resolved,
                attrs: Some(attrs),
            }),
            Err(err) => {
                let _ = self.request(4, &prefix, STATUS).await;
                Err(err)
            }
        }
    }
    async fn reconnect_once(&mut self, error: anyhow::Error) -> Result<()> {
        if !(error.is::<std::io::Error>() || error.is::<tokio::time::error::Elapsed>()) {
            return Err(error);
        }
        let Some((dev, secret)) = self.retry.take() else {
            return Err(error);
        };
        let mut client = Self::connect(&dev, &secret)
            .await
            .context("断点续传连接失败")?;
        if self.scope_root.is_some() {
            client.scope_root = self.scope_root.clone();
            client.bind_root(policy::file_root(&dev)).await?;
        }
        *self = client;
        Ok(())
    }
    fn append_request(&mut self, buf: &mut Vec<u8>, op: u8, body: &[u8]) -> u32 {
        self.seq = self.seq.wrapping_add(1);
        let id = if op == 1 { 3 } else { self.seq };
        number(buf, 5 + body.len() as u32);
        buf.push(op);
        number(buf, id);
        buf.extend_from_slice(body);
        id
    }
    async fn receive(&mut self) -> Result<(u32, Packet)> {
        let mut head = [0u8; 9];
        self.io.output.read_exact_bytes(&mut head[..4]).await?;
        let len = u32::from_be_bytes(head[..4].try_into()?);
        ensure!((5..=2_000_000).contains(&len), "远端未正确响应 SFTP");
        self.io.output.read_exact_bytes(&mut head[4..]).await?;
        let kind = head[4];
        let id = u32::from_be_bytes(head[5..].try_into()?);
        let mut data = vec![0; len as usize - 5];
        self.io.output.read_exact_bytes(&mut data).await?;
        Ok((id, Packet { kind, data, pos: 0 }))
    }
    async fn request(&mut self, op: u8, body: &[u8], expected: u8) -> Result<Packet> {
        timeout(Duration::from_secs(30), async {
            let mut batch = Vec::with_capacity(body.len() + 9);
            let id = self.append_request(&mut batch, op, body);
            self.io.input.write_bytes(&batch).await?;
            self.io.input.flush_bytes().await?;
            let (received, mut packet) = self.receive().await?;
            ensure!(received == id, "SFTP 请求不匹配");
            if !packet.check(expected)? {
                packet.kind = 0;
            }
            Ok(packet)
        })
        .await
        .context("SFTP 请求超时")?
    }

    // Keep in-flight memory bounded. Consume the entire window before checking
    // statuses so a failed block cannot leave replies for the next operation.
    async fn exchange(&mut self, batch: &[u8], ids: &[u32]) -> Result<Vec<Packet>> {
        #[cfg(test)]
        if let Some(n) = self.interrupt_after.as_mut() {
            if *n == 0 {
                return Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset).into());
            }
            *n -= 1;
        }
        timeout(Duration::from_secs(30), async {
            self.io.input.write_bytes(batch).await?;
            self.io.input.flush_bytes().await?;
            let mut packets = HashMap::new();
            for _ in ids {
                let (id, packet) = self.receive().await?;
                ensure!(
                    ids.contains(&id) && packets.insert(id, packet).is_none(),
                    "SFTP 数据块编号异常"
                );
            }
            ids.iter()
                .map(|id| packets.remove(id).context("缺少数据块"))
                .collect()
        })
        .await
        .context("SFTP 传输超时")?
    }
    // Desktop browsing needs both the canonical path and a directory handle.
    // Send independent requests together and match replies even if reordered.
    async fn open_directory(&mut self, path: &str) -> Result<(String, Vec<u8>)> {
        if self.scope_root.is_some() {
            let resolved = self.guard_existing(path).await?;
            ensure!(self.lstat(&resolved).await?.is_dir(), "目标不是目录");
            let handle = self.path(11, &resolved, HANDLE).await?.bytes()?;
            let verify = async {
                ensure!(
                    self.guard_existing(path).await? == resolved
                        && self.guard_existing(&resolved).await? == resolved
                        && self.lstat(&resolved).await?.is_dir(),
                    "远端目录已变化"
                );
                Ok(())
            }
            .await;
            if let Err(err) = verify {
                let mut prefix = vec![];
                string(&mut prefix, &handle);
                let _ = self.request(4, &prefix, STATUS).await;
                return Err(err);
            }
            return Ok((resolved, handle));
        }
        let (resolved, handle) = timeout(Duration::from_secs(30), async {
            let mut body = vec![];
            string(&mut body, path.as_bytes());
            let mut batch = vec![];
            let real_id = self.append_request(&mut batch, 16, &body);
            let open_id = self.append_request(&mut batch, 11, &body);
            self.io.input.write_bytes(&batch).await?;
            self.io.input.flush_bytes().await?;
            let first = self.receive().await?;
            let second = self.receive().await?;
            let (mut real, mut handle) = match (first.0, second.0) {
                (a, b) if a == real_id && b == open_id => (first.1, second.1),
                (a, b) if a == open_id && b == real_id => (second.1, first.1),
                _ => bail!("SFTP 请求不匹配"),
            };
            real.check(NAME)?;
            handle.check(HANDLE)?;
            ensure!(real.int()? == 1, "无法解析目录路径");
            Ok::<_, anyhow::Error>((real.text()?, handle.bytes()?))
        })
        .await
        .context("打开目录超时，请重试")??;
        Ok((resolved, handle))
    }
    async fn path(&mut self, op: u8, path: &str, expected: u8) -> Result<Packet> {
        let mut buf = vec![];
        string(&mut buf, path.as_bytes());
        self.request(op, &buf, expected).await
    }
    async fn handle(&mut self, path: &str, flags: u32) -> Result<Vec<u8>> {
        let mut buf = vec![];
        string(&mut buf, path.as_bytes());
        number(&mut buf, flags);
        number(&mut buf, 4);
        number(&mut buf, 0o600);
        let handle = self.request(3, &buf, HANDLE).await?.bytes()?;
        let mut prefix = vec![];
        string(&mut prefix, &handle);
        Ok(prefix)
    }
    pub async fn list(&mut self, path: &str) -> Result<Value> {
        let (resolved, handle) = if self.scope_root.is_some() {
            self.open_directory(path).await?
        } else {
            let mut real = self.path(16, path, NAME).await?;
            ensure!(real.int()? == 1, "无法解析目录路径");
            let resolved = real.text()?;
            let handle = self.path(11, &resolved, HANDLE).await?.bytes()?;
            (resolved, handle)
        };
        let mut entries = Vec::new();
        let read = self
            .read_directory(&handle, |page| entries.extend_from_slice(page))
            .await;
        if read.is_err() {
            let mut prefix = vec![];
            string(&mut prefix, &handle);
            let _ = self.request(4, &prefix, STATUS).await;
        }
        read?;
        Ok(json!({"path":resolved,"entries":entries}))
    }
    pub async fn list_pages(
        &mut self,
        path: &str,
        mut deliver: impl FnMut(&str, &[Value]),
    ) -> Result<String> {
        let (resolved, handle) = self.open_directory(path).await?;
        let result = self
            .read_directory(&handle, |page| deliver(&resolved, page))
            .await;
        if result.is_err() {
            let mut prefix = vec![];
            string(&mut prefix, &handle);
            let _ = self.request(4, &prefix, STATUS).await;
        }
        result?;
        Ok(resolved)
    }
    async fn read_directory(
        &mut self,
        handle: &[u8],
        mut deliver: impl FnMut(&[Value]),
    ) -> Result<()> {
        let mut prefix = vec![];
        string(&mut prefix, handle);
        let mut total = 0;
        loop {
            let mut page = self.request(12, &prefix, NAME).await?;
            if page.kind == 0 {
                break;
            }
            let count = page.int()?;
            if count == 0 {
                break;
            }
            let mut entries = vec![];
            for _ in 0..count {
                let name = page.text()?;
                page.bytes()?;
                let (size, mode, mtime) = page.attrs()?;
                if name == "." || name == ".." || name.contains('/') {
                    continue;
                }
                entries.push(
                    json!({"name":name,"size":size,"time":mtime,"dir":mode&0o170000==DIR,
                    "link":mode&0o170000==LINK,"regular":mode&0o170000==FILE,"mode":format!("{:03o}",mode&0o777)}),
                );
                total += 1;
                ensure!(total <= 20000, "目录超过 20000 项");
            }
            deliver(&entries);
        }
        self.request(4, &prefix, STATUS).await?;
        Ok(())
    }
    pub async fn read(
        &mut self,
        path: &str,
        local: Option<&str>,
        limit: usize,
        progress: impl Fn(u64) -> Result<()>,
    ) -> Result<Value> {
        self.read_to(path, local, limit, false, progress).await
    }
    pub async fn read_to(
        &mut self,
        path: &str,
        local: Option<&str>,
        limit: usize,
        replace: bool,
        progress: impl Fn(u64) -> Result<()>,
    ) -> Result<Value> {
        let temp = match local {
            Some(dest) => Some(tempfile::NamedTempFile::new_in(
                Path::new(dest).parent().context("下载路径无效")?,
            )?),
            None => None,
        };
        let mut target = temp
            .as_ref()
            .map(|tmp| tmp.reopen().map(File::from_std))
            .transpose()?;
        let OpenFile {
            mut prefix,
            path: opened_path,
            attrs,
        } = self.open_file_guarded(path).await?;
        let download = async {
            let initial = if self.retry.is_some() && local.is_some() {
                Some(match attrs {
                    Some(attrs) => attrs,
                    None => self.handle_attrs(&prefix).await?,
                })
            } else {
                None
            };
            let mut offset = 0u64;
            let mut result = vec![];
            'download: loop {
                let mut batch = Vec::new();
                let mut ids = Vec::new();
                for n in 0..if target.is_some() { 8 } else { 1 } {
                    let mut buf = prefix.clone();
                    buf.extend((offset + n * BLOCK as u64).to_be_bytes());
                    number(&mut buf, BLOCK as u32);
                    ids.push(self.append_request(&mut batch, READ, &buf));
                }
                let replies = match self.exchange(&batch, &ids).await {
                    Ok(replies) => replies,
                    Err(error) if initial.is_some() => {
                        progress(offset)?;
                        self.reconnect_once(error).await?;
                        let reopened = self.open_file_guarded(path).await?;
                        prefix = reopened.prefix;
                        let current = match reopened.attrs {
                            Some(attrs) => attrs,
                            None => self.handle_attrs(&prefix).await?,
                        };
                        ensure!(
                            reopened.path == opened_path
                                && initial.as_ref() == Some(&current)
                                && current.is_file()
                                && current.mtime.is_some()
                                && current.size.is_some_and(|size| offset <= size),
                            "远端文件已变化或无法校验，请重新下载"
                        );
                        continue 'download;
                    }
                    Err(error) => return Err(error),
                };
                for mut reply in replies {
                    if !reply.check(DATA)? {
                        break 'download;
                    }
                    let data = reply.bytes()?;
                    ensure!(
                        !data.is_empty() && data.len() <= BLOCK,
                        "SFTP 数据块长度异常"
                    );
                    if let Some(out) = target.as_mut() {
                        out.write_all(&data).await?
                    } else {
                        ensure!(result.len() + data.len() <= limit, "文件超出文本预览上限");
                        result.extend(&data);
                    }
                    offset += data.len() as u64;
                    progress(offset)?;
                    // A short read is not EOF. Reissue from the actual contiguous offset.
                    if data.len() != BLOCK {
                        continue 'download;
                    }
                }
            }
            if let Some(out) = target.as_mut() {
                out.flush().await?;
            }
            Ok::<_, anyhow::Error>((offset, result))
        }
        .await;
        let closed = self.request(4, &prefix, STATUS).await;
        let (offset, result) = download?;
        closed?;
        drop(target);
        progress(offset)?;
        if let (Some(temp), Some(dest)) = (temp, local) {
            if replace {
                ensure!(
                    std::fs::symlink_metadata(dest)?.is_file(),
                    "仅允许替换普通文件"
                );
                temp.persist(dest).context("无法替换本机文件")?;
            } else {
                temp.persist_noclobber(dest)
                    .context("无法保存，目标文件可能已存在，请选择新名称")?;
            }
        }
        ensure!(!result.contains(&0), "二进制文件请下载后打开");
        Ok(
            json!({"content":String::from_utf8(result).context("仅支持 UTF-8 文本，其他编码请下载后打开")?,"size":offset}),
        )
    }
    pub async fn write(
        &mut self,
        path: &str,
        local: Option<&str>,
        content: &str,
        overwrite: bool,
        expected: Option<&str>,
        progress: impl Fn(u64) -> Result<()>,
    ) -> Result<Value> {
        let mut source = match local {
            Some(src) => Some(File::open(src).await?),
            None => None,
        };
        let scoped = self.scope_root.is_some();
        let (target, mode) = if scoped {
            let (target, existing) = self.guard_target(path, overwrite).await?;
            (target, existing.map(|attrs| attrs.mode & 0o777))
        } else if overwrite {
            self.guard_existing(path).await?;
            let attrs = self.lstat(path).await?;
            ensure!(attrs.is_file(), "仅允许替换普通文件");
            (path.to_owned(), Some(attrs.mode & 0o777))
        } else {
            (path.to_owned(), None)
        };
        let parent = if scoped {
            split_parent(&target)?.0
        } else {
            Path::new(&target)
                .parent()
                .and_then(Path::to_str)
                .context("路径无效")?
        };
        let temp_path = format!("{}/.ssh-as-{}.part", parent.trim_end_matches('/'), uid());
        let mut prefix = self.handle(&temp_path, 2 | 8 | 32).await?;
        let temp = TemporaryUpload {
            path: temp_path,
            parent: parent.into(),
        };
        let mut opened = true;
        let result = async {
            if scoped {
                ensure!(
                    self.handle_attrs(&prefix).await?.is_file(),
                    "暂存句柄不是普通文件"
                );
                self.guard_temp(&temp).await?;
            }
            let mut offset = 0u64;
            let mut block = vec![0; BLOCK];
            loop {
                let mut batch = Vec::new();
                let mut ids = Vec::new();
                let start = offset;
                for _ in 0..if source.is_some() { 8 } else { 1 } {
                    let bytes = if let Some(file) = source.as_mut() {
                        let size = file.read(&mut block).await?;
                        &block[..size]
                    } else {
                        let rest = &content.as_bytes()[offset as usize..];
                        &rest[..rest.len().min(BLOCK)]
                    };
                    if bytes.is_empty() {
                        break;
                    }
                    let mut buf = prefix.clone();
                    buf.extend(offset.to_be_bytes());
                    string(&mut buf, bytes);
                    ids.push(self.append_request(&mut batch, WRITE, &buf));
                    offset += bytes.len() as u64;
                }
                if ids.is_empty() {
                    break;
                }
                let replies = match self.exchange(&batch, &ids).await {
                    Ok(replies) => replies,
                    Err(error) if source.is_some() && self.retry.is_some() => {
                        progress(start)?;
                        self.reconnect_once(error).await?;
                        let attrs = self.guard_temp(&temp).await?;
                        ensure!(
                            attrs
                                .size
                                .is_some_and(|len| (start..=offset).contains(&len)),
                            "上传暂存文件已变化，请重新传输"
                        );
                        prefix = self.handle(&temp.path, 2).await?;
                        source
                            .as_mut()
                            .context("缺少源文件")?
                            .seek(std::io::SeekFrom::Start(start))
                            .await?;
                        offset = start;
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                for mut reply in replies {
                    reply.check(STATUS)?;
                }
                progress(offset)?;
            }
            opened = false;
            self.request(4, &prefix, STATUS).await?;
            progress(offset)?;
            if let Some(mode) = mode {
                if scoped {
                    self.guard_temp(&temp).await?;
                }
                self.change_path("chmod", &temp.path, &format!("{mode:o}"))
                    .await?;
                // Compare just before rename. SFTP has no atomic compare-and-swap.
                if let Some(expected) = expected {
                    ensure!(self.lstat(&target).await?.is_file(), "远端文件类型已变更");
                    let current = self.read(path, None, TEXT_LIMIT, |_| Ok(())).await?;
                    ensure!(
                        text_revision(current["content"].as_str().context("读取文本失败")?)
                            == expected,
                        "远端内容已更改，未覆盖。请复制保留本地修改后重新打开"
                    );
                }
            }
            if scoped {
                self.guard_temp(&temp).await?;
                ensure!(
                    self.guard_target(path, overwrite).await?.0 == target,
                    "远端目标路径已变化"
                );
            } else if overwrite {
                ensure!(self.lstat(&target).await?.is_file(), "远端文件类型已变更");
            }
            if overwrite {
                let mut buf = vec![];
                string(&mut buf, b"posix-rename@openssh.com");
                string(&mut buf, temp.path.as_bytes());
                string(&mut buf, target.as_bytes());
                self.request(200, &buf, STATUS)
                    .await
                    .context("远端无法原子替换，原文件已保留")?;
            } else {
                self.change_path("rename", &temp.path, &target)
                    .await
                    .context("无法创建文件，目标可能已经存在")?;
            }
            Ok(json!({"size":offset}))
        }
        .await;
        if result.is_err() {
            if opened {
                let _ = self.request(4, &prefix, STATUS).await;
            }
            if !scoped || self.guard_temp(&temp).await.is_ok() {
                let _ = self.change_path("delete", &temp.path, "").await;
            }
        }
        result
    }
    pub async fn change(&mut self, op: &str, path: &str, to: &str) -> Result<Value> {
        let mut target = to.to_owned();
        if self.scope_root.is_some() {
            if self.scope_root.as_deref() != Some("/") {
                policy::check_components_safe(path.split('/').skip(1))?;
            }
            match op {
                "mkdir" => {
                    let (resolved, _) = self.guard_target(path, false).await?;
                    return self.change_path(op, &resolved, to).await;
                }
                "rename" => {
                    self.guard_existing(path).await?;
                    target = self.guard_target(to, false).await?.0;
                }
                "chmod" | "delete" | "rmdir" => {
                    self.guard_existing(path).await?;
                }
                _ => {}
            }
        }
        self.change_path(op, path, &target).await
    }
    async fn change_path(&mut self, op: &str, path: &str, to: &str) -> Result<Value> {
        let mut buf = vec![];
        string(&mut buf, path.as_bytes());
        let code = match op {
            "mkdir" => {
                number(&mut buf, 0);
                14
            }
            "rename" => {
                string(&mut buf, to.as_bytes());
                18
            }
            "chmod" => {
                let mode = u32::from_str_radix(to, 8)?;
                ensure!(mode <= 0o777, "权限无效");
                number(&mut buf, 4);
                number(&mut buf, mode);
                9
            }
            "delete" => 13,
            "rmdir" => 15,
            _ => bail!("未知文件操作"),
        };
        self.request(code, &buf, STATUS).await?;
        Ok(json!({"ok":true}))
    }

    pub(crate) async fn check_components(&mut self, path: &str, kind: u32) -> Result<()> {
        let mut current = String::new();
        for part in path.split('/').skip(1) {
            current.push('/');
            current.push_str(part);
            let (_, mode, _) = self.path(7, &current, ATTRS).await?.attrs()?;
            ensure!(
                mode & 0o170000 == if current == path { kind } else { DIR },
                "禁止链接和特殊文件"
            );
        }
        Ok(())
    }
    pub async fn agent(&mut self, action: &Action) -> Result<Value> {
        match action {
            Action::List { path } => {
                self.bind_agent_path(path, false).await?;
                let mut listing = self.list(path).await?;
                let entries = listing["entries"]
                    .as_array_mut()
                    .context("无法读取目录内容")?;
                entries.retain(|entry| {
                    entry["link"] == false
                        && entry["name"].as_str().is_some_and(|name| {
                            !name.contains(['/', '\\'])
                                && (self.scope_root.as_deref() == Some("/")
                                    || policy::check_path(&format!("{path}/{name}")).is_ok())
                        })
                });
                let truncated = entries.len() > 300;
                entries.truncate(300);
                listing["path"] = json!(path);
                listing["truncated"] = json!(truncated);
                Ok(listing)
            }
            Action::Read { path } => {
                self.bind_agent_path(path, false).await?;
                self.read(path, None, 65536, |_| Ok(())).await
            }
            Action::Write {
                path,
                content,
                overwrite,
            } => {
                self.bind_agent_path(path, true).await?;
                self.write(path, None, content, *overwrite, None, |_| Ok(()))
                    .await
            }
            Action::Mkdir { path } => {
                self.bind_agent_path(path, true).await?;
                self.change("mkdir", path, "").await
            }
            Action::RunShell { .. }
            | Action::ContainerFile { .. }
            | Action::Exec { .. }
            | Action::DockerQuery { .. } => {
                bail!("错误的 SFTP 操作")
            }
        }
    }

    pub async fn query_file(&mut self, query: &FileQuery) -> Result<Value> {
        query.validate()?;
        let path = query.path();
        self.bind_agent_path(path, false).await?;
        let opened = self.open_file_guarded(path).await?;
        let prefix = &opened.prefix;
        let result = async {
            let size = opened
                .attrs
                .and_then(|attrs| attrs.size)
                .context("远端文件未返回大小")?;
            match query {
                FileQuery::Head { n, .. } => {
                    let (data, incomplete) = self.read_query_front(prefix, size, Some(*n)).await?;
                    query_output(query, &data, incomplete)
                }
                FileQuery::Grep { .. } => {
                    let (data, incomplete) = self.read_query_front(prefix, size, None).await?;
                    query_output(query, &data, incomplete)
                }
                FileQuery::Tail { n, .. } => {
                    let (data, incomplete) = self.read_query_tail(prefix, size, *n).await?;
                    query_output(query, &data, incomplete)
                }
            }
        }
        .await;
        let closed = self.request(4, prefix, STATUS).await;
        let output = result?;
        closed?;
        Ok(output)
    }

    async fn read_query_chunk(
        &mut self,
        prefix: &[u8],
        offset: u64,
        len: usize,
    ) -> Result<Vec<u8>> {
        let mut body = prefix.to_vec();
        body.extend(offset.to_be_bytes());
        number(&mut body, len as u32);
        let mut reply = self.request(READ, &body, DATA).await?;
        ensure!(reply.kind == DATA, "读取中远端文件已缩短");
        let bytes = reply.bytes()?;
        ensure!(
            !bytes.is_empty() && bytes.len() <= len,
            "SFTP 数据块长度异常"
        );
        ensure!(!bytes.contains(&0), "文件查询仅支持 UTF-8 文本");
        Ok(bytes)
    }

    async fn read_query_front(
        &mut self,
        prefix: &[u8],
        size: u64,
        mut remaining_lines: Option<usize>,
    ) -> Result<(Vec<u8>, bool)> {
        let limit = size.min(QUERY_SCAN_LIMIT as u64) as usize;
        let mut data = Vec::new();
        while data.len() < limit {
            let chunk = self
                .read_query_chunk(prefix, data.len() as u64, BLOCK.min(limit - data.len()))
                .await?;
            if let Some(remaining) = &mut remaining_lines {
                for (index, _) in chunk.iter().enumerate().filter(|(_, b)| **b == b'\n') {
                    *remaining -= 1;
                    if *remaining == 0 {
                        data.extend_from_slice(&chunk[..=index]);
                        return Ok((data, false));
                    }
                }
            }
            data.extend_from_slice(&chunk);
        }
        Ok((data, (limit as u64) < size))
    }

    async fn read_query_tail(
        &mut self,
        prefix: &[u8],
        size: u64,
        n: usize,
    ) -> Result<(Vec<u8>, bool)> {
        let start = size.saturating_sub(QUERY_SCAN_LIMIT as u64);
        let mut offset = size;
        let mut chunks = Vec::new();
        let mut newlines = 0;
        let mut required = n;
        while offset > start && newlines < required {
            let len = (offset - start).min(BLOCK as u64) as usize;
            offset -= len as u64;
            let mut chunk = Vec::with_capacity(len);
            while chunk.len() < len {
                let part = self
                    .read_query_chunk(prefix, offset + chunk.len() as u64, len - chunk.len())
                    .await?;
                chunk.extend(part);
            }
            if chunks.is_empty() && chunk.ends_with(b"\n") {
                required += 1;
            }
            newlines += chunk.iter().filter(|b| **b == b'\n').count();
            chunks.push(chunk);
        }
        let incomplete = offset != 0 && newlines < required;
        let mut data: Vec<u8> = chunks.into_iter().rev().flatten().collect();
        if offset != 0 {
            let next_line = data
                .iter()
                .position(|&b| b == b'\n')
                .map_or(data.len(), |i| i + 1);
            data.drain(..next_line);
        }
        Ok((data, incomplete))
    }
}

fn split_parent(path: &str) -> Result<(&str, &str)> {
    let (dir, leaf) = path.rsplit_once('/').context("路径无效")?;
    ensure!(!leaf.is_empty(), "禁止操作根目录本身");
    Ok((if dir.is_empty() { "/" } else { dir }, leaf))
}

fn check_canonical_root(path: &str) -> Result<()> {
    let mut parts = path.split('/').skip(1);
    policy::check_components_safe(parts.clone())?;
    let first = parts
        .next()
        .context("远端返回了无效的真实根目录")?
        .to_ascii_lowercase();
    let second = parts
        .next()
        .context("真实根目录需指定子目录")?
        .to_ascii_lowercase();
    let data_root = match first.as_str() {
        "bin" | "boot" | "dev" | "etc" | "lib" | "lib32" | "lib64" | "proc" | "run" | "sbin"
        | "sys" | "system" | "usr" => false,
        "var" => matches!(second.as_str(), "log" | "www") && parts.next().is_some(),
        "private" => match second.as_str() {
            "tmp" => parts.next().is_some(),
            "var" => {
                parts.next().is_some_and(|name| {
                    name.eq_ignore_ascii_case("log") || name.eq_ignore_ascii_case("www")
                }) && parts.next().is_some()
            }
            _ => false,
        },
        _ => true,
    };
    ensure!(data_root, "受保护的真实系统路径");
    Ok(())
}

fn append_query_text(output: &mut String, text: &str) -> bool {
    let end = text.floor_char_boundary(text.len().min(QUERY_OUTPUT_LIMIT - output.len()));
    output.push_str(&text[..end]);
    end == text.len()
}

fn query_output(query: &FileQuery, data: &[u8], incomplete: bool) -> Result<Value> {
    let text = match std::str::from_utf8(data) {
        Ok(text) => text,
        Err(err)
            if incomplete
                && !matches!(query, FileQuery::Tail { .. })
                && err.error_len().is_none() =>
        {
            std::str::from_utf8(&data[..err.valid_up_to()])?
        }
        Err(_) => bail!("文件查询仅支持 UTF-8 文本"),
    };
    let mut stdout = String::new();
    let mut exit_code = 0;
    let mut warnings = Vec::new();
    if incomplete {
        warnings.push("扫描达到 4 MiB 上限，结果不完整");
    }
    let output_fits = match query {
        FileQuery::Head { .. } => append_query_text(&mut stdout, text),
        FileQuery::Tail { n, .. } => {
            let without_final_newline = text.strip_suffix('\n').unwrap_or(text);
            let start = without_final_newline
                .rmatch_indices('\n')
                .nth(*n - 1)
                .map_or(0, |(index, _)| index + 1);
            append_query_text(&mut stdout, &text[start..])
        }
        FileQuery::Grep { literal, .. } => {
            // A scan-limited trailing fragment is not a complete line.
            let text = if incomplete {
                text.rsplit_once('\n').map_or("", |(prefix, _)| prefix)
            } else {
                text
            };
            let mut matches = text
                .split_inclusive('\n')
                .enumerate()
                .filter(|(_, line)| line.contains(literal))
                .peekable();
            if matches.peek().is_none() && !incomplete {
                exit_code = 1;
            }
            let fits = matches.by_ref().take(GREP_MATCH_LIMIT).all(|(i, line)| {
                append_query_text(&mut stdout, &format!("{}:", i + 1))
                    && append_query_text(&mut stdout, line)
                    && (line.ends_with('\n') || append_query_text(&mut stdout, "\n"))
            });
            if fits && matches.next().is_some() {
                warnings.push("匹配达到 200 行上限，结果不完整");
            }
            fits
        }
    };
    if !output_fits {
        warnings.push("输出达到 64 KiB 上限，结果已截断");
    }
    Ok(json!({
        "stdout": stdout, "stderr": warnings.join("\n"), "exitCode": exit_code,
        "truncated": !warnings.is_empty()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn report_specific_connection_failures() {
        for (msg, timed_out, hint) in [
            ("", true, "超时"),
            ("Connection timed out", false, "超时"),
            ("Host key verification failed.", false, "指纹"),
            ("Permission denied (publickey)", false, "登录被拒绝"),
            ("subsystem request failed on channel 0", false, "文件服务"),
        ] {
            assert!(connection_hint(msg, timed_out).contains(hint));
        }
    }

    #[derive(Clone, Debug)]
    enum Node {
        Dir,
        File(String),
        Link(String),
    }
    enum MockHandle {
        File(String),
        Directory { path: String, listed: bool },
    }
    struct Fs {
        nodes: HashMap<String, Node>,
        next_handle: u32,
        handles: HashMap<String, MockHandle>,
        // (opened path, switched path, new target)
        swap_on_open: Vec<(String, String, String)>,
        swap_temp_after_write: Option<String>,
        replace_after_write: Option<(String, Node)>,
        collide_temp: bool,
        denied: HashMap<(u8, String), u32>,
        handle_attrs: HashMap<String, Attrs>,
        path_attrs: HashMap<String, Attrs>,
        read_ranges: Vec<(u64, usize)>,
        max_read: usize,
        rename_ops: Vec<(String, String)>,
    }
    impl Fs {
        fn new(root: &str) -> Self {
            let mut nodes: HashMap<String, Node> = HashMap::new();
            nodes.insert("/".to_owned(), Node::Dir);
            for p in ["/srv", "/srv/app", "/srv/app2", "/tmp", "/etc"] {
                nodes.insert(p.into(), Node::Dir);
            }
            nodes.insert("/srv/app/ok.txt".into(), Node::File("hello".into()));
            nodes.insert("/srv/app2/secret.txt".into(), Node::File("sibling".into()));
            nodes.insert("/etc/passwd".into(), Node::File("root:x:0".into()));
            nodes.insert("/tmp/outside.txt".into(), Node::File("outside".into()));
            // Symlink pointing outside root, symlink pointing inside root, and a symlinked dir.
            nodes.insert(
                "/srv/app/escape.txt".into(),
                Node::Link("/etc/passwd".into()),
            );
            nodes.insert("/srv/app/out_dir".into(), Node::Link("/srv/app2".into()));
            nodes.insert(
                "/srv/app/inner_link".into(),
                Node::Link("/srv/app/ok.txt".into()),
            );
            nodes.insert("/srv/app/linkdir".into(), Node::Link("/srv/app".into()));
            let _ = root;
            Self {
                nodes,
                next_handle: 1,
                handles: HashMap::new(),
                swap_on_open: vec![],
                swap_temp_after_write: None,
                replace_after_write: None,
                collide_temp: false,
                denied: HashMap::new(),
                handle_attrs: HashMap::new(),
                path_attrs: HashMap::new(),
                read_ranges: vec![],
                max_read: BLOCK,
                rename_ops: vec![],
            }
        }
        fn resolve(&self, path: &str) -> Result<String> {
            self.resolve_at_depth(path, 0)
        }
        fn resolve_at_depth(&self, path: &str, depth: usize) -> Result<String> {
            if !path.starts_with('/') {
                bail!("relative path unsupported in mock");
            }
            ensure!(depth < 16, "too many links in mock");
            if path == "/" {
                return Ok(path.into());
            }
            let mut cur = String::new();
            let parts: Vec<&str> = path.split('/').skip(1).filter(|p| !p.is_empty()).collect();
            for (i, part) in parts.iter().enumerate() {
                cur = format!("{cur}/{part}");
                if let Some(Node::Link(target)) = self.nodes.get(&cur) {
                    let rest = if i + 1 < parts.len() {
                        format!("/{}", parts[i + 1..].join("/"))
                    } else {
                        String::new()
                    };
                    return self.resolve_at_depth(&format!("{target}{rest}"), depth + 1);
                }
            }
            Ok(cur)
        }
        fn resolve_parent(&self, path: &str) -> Result<String> {
            if path == "/" {
                return Ok(path.into());
            }
            let (parent, leaf) = split_parent(path)?;
            let parent = self.resolve(parent)?;
            ensure!(
                matches!(self.nodes.get(&parent), Some(Node::Dir)),
                "mock parent is missing"
            );
            Ok(format!("{}/{leaf}", parent.trim_end_matches('/')))
        }
        fn attrs(node: &Node) -> Attrs {
            Attrs {
                size: Some(match node {
                    Node::File(c) => c.len() as u64,
                    _ => 0,
                }),
                mode: match node {
                    Node::Dir => 0o040755,
                    Node::File(_) => 0o100644,
                    Node::Link(_) => 0o120777,
                },
                mtime: Some(100),
            }
        }
        fn attrs_body(attrs: &Attrs) -> Vec<u8> {
            let mut body = vec![];
            let flags =
                4 | u32::from(attrs.size.is_some()) | (u32::from(attrs.mtime.is_some()) << 3);
            number(&mut body, flags);
            if let Some(size) = attrs.size {
                body.extend(size.to_be_bytes());
            }
            number(&mut body, attrs.mode);
            if let Some(mtime) = attrs.mtime {
                number(&mut body, mtime);
                number(&mut body, mtime);
            }
            body
        }
        fn attrs_packet(id: u32, attrs: &Attrs) -> Vec<u8> {
            packet(ATTRS, id, &Self::attrs_body(attrs))
        }
    }
    fn packet(kind: u8, id: u32, body: &[u8]) -> Vec<u8> {
        let mut out = vec![];
        number(&mut out, (5 + body.len()) as u32);
        out.push(kind);
        number(&mut out, id);
        out.extend_from_slice(body);
        out
    }
    fn status(id: u32, code: u32) -> Vec<u8> {
        let mut b = vec![];
        number(&mut b, code);
        string(&mut b, b"status");
        packet(STATUS, id, &b)
    }
    fn name_reply(id: u32, path: &str) -> Vec<u8> {
        let mut b = vec![];
        number(&mut b, 1);
        string(&mut b, path.as_bytes());
        string(&mut b, b"");
        number(&mut b, 0);
        packet(NAME, id, &b)
    }

    async fn mock_server(mut stream: tokio::io::DuplexStream, fs: Arc<Mutex<Fs>>) {
        loop {
            let mut lenb = [0u8; 4];
            if stream.read_exact(&mut lenb).await.is_err() {
                break;
            }
            let len = u32::from_be_bytes(lenb) as usize;
            let mut buf = vec![0u8; len];
            if stream.read_exact(&mut buf).await.is_err() {
                break;
            }
            let mut p = Packet {
                kind: buf[0],
                data: buf[1..].to_vec(),
                pos: 4,
            };
            let id = u32::from_be_bytes(buf[1..5].try_into().unwrap());
            let reply = match p.kind {
                1 => packet(2, 3, &[3]),
                16 => {
                    let path = p.text().unwrap_or_default();
                    let fs = fs.lock().unwrap();
                    if let Some(&code) = fs.denied.get(&(16, path.clone())) {
                        status(id, code)
                    } else {
                        match fs.resolve(&path) {
                            Ok(res) if fs.nodes.contains_key(&res) => name_reply(id, &res),
                            _ => status(id, 2),
                        }
                    }
                }
                7 | 17 => {
                    let path = p.text().unwrap_or_default();
                    let fs = fs.lock().unwrap();
                    let real = if p.kind == 7 {
                        fs.resolve_parent(&path)
                    } else {
                        fs.resolve(&path)
                    };
                    match (fs.denied.get(&(p.kind, path)), real) {
                        (Some(&code), _) => status(id, code),
                        (None, Ok(real)) => match fs.nodes.get(&real) {
                            Some(node) => match fs.path_attrs.get(&real) {
                                Some(attrs) => Fs::attrs_packet(id, attrs),
                                None => Fs::attrs_packet(id, &Fs::attrs(node)),
                            },
                            None => status(id, 2),
                        },
                        (None, Err(_)) => status(id, 2),
                    }
                }
                3 => {
                    let path = p.text().unwrap_or_default();
                    let flags = p.int().unwrap_or(0);
                    let mut fs = fs.lock().unwrap();
                    for (opened_path, switched_path, new_target) in fs.swap_on_open.clone() {
                        if opened_path == path {
                            fs.nodes.insert(switched_path, Node::Link(new_target));
                        }
                    }
                    match fs.resolve_parent(&path) {
                        Ok(leaf) => {
                            if flags & 8 != 0 && fs.collide_temp {
                                fs.nodes.insert(
                                    leaf.clone(),
                                    Node::File("someone else's upload".into()),
                                );
                                fs.collide_temp = false;
                            }
                            if flags & 32 != 0 && fs.nodes.contains_key(&leaf) {
                                status(id, 4)
                            } else {
                                if flags & 8 != 0 {
                                    fs.nodes
                                        .entry(leaf)
                                        .or_insert_with(|| Node::File(String::new()));
                                }
                                match fs.resolve(&path).ok().filter(|real| {
                                    matches!(fs.nodes.get(real), Some(Node::File(_)))
                                }) {
                                    Some(real) => {
                                        let h = format!("h{}", fs.next_handle);
                                        fs.next_handle += 1;
                                        fs.handles.insert(h.clone(), MockHandle::File(real));
                                        let mut b = vec![];
                                        string(&mut b, h.as_bytes());
                                        packet(HANDLE, id, &b)
                                    }
                                    _ => status(id, 2),
                                }
                            }
                        }
                        Err(_) => status(id, 2),
                    }
                }
                11 => {
                    let path = p.text().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    match fs.resolve(&path) {
                        Ok(real) if matches!(fs.nodes.get(&real), Some(Node::Dir)) => {
                            let h = format!("d{}", fs.next_handle);
                            fs.next_handle += 1;
                            fs.handles.insert(
                                h.clone(),
                                MockHandle::Directory {
                                    path: real,
                                    listed: false,
                                },
                            );
                            let mut b = vec![];
                            string(&mut b, h.as_bytes());
                            packet(HANDLE, id, &b)
                        }
                        _ => status(id, 2),
                    }
                }
                12 => {
                    let handle = p.text().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    match fs.handles.get_mut(&handle) {
                        Some(MockHandle::Directory { path, listed }) if !*listed => {
                            *listed = true;
                            let prefix = format!("{}/", path.trim_end_matches('/'));
                            let mut entries: Vec<_> = fs
                                .nodes
                                .iter()
                                .filter_map(|(path, node)| {
                                    let name = path.strip_prefix(&prefix)?;
                                    (!name.is_empty() && !name.contains('/'))
                                        .then_some((name, node))
                                })
                                .collect();
                            entries.sort_unstable_by_key(|(name, _)| *name);
                            let mut body = vec![];
                            number(&mut body, entries.len() as u32);
                            for (name, node) in entries {
                                string(&mut body, name.as_bytes());
                                string(&mut body, b"");
                                body.extend(Fs::attrs_body(&Fs::attrs(node)));
                            }
                            packet(NAME, id, &body)
                        }
                        Some(MockHandle::Directory { .. }) => status(id, 1),
                        _ => status(id, 2),
                    }
                }
                8 => {
                    let handle = p.text().unwrap_or_default();
                    let fs = fs.lock().unwrap();
                    match fs.handles.get(&handle) {
                        Some(MockHandle::File(path)) => match fs.handle_attrs.get(path) {
                            Some(attrs) => Fs::attrs_packet(id, attrs),
                            None => match fs.nodes.get(path) {
                                Some(node @ Node::File(_)) => {
                                    Fs::attrs_packet(id, &Fs::attrs(node))
                                }
                                _ => status(id, 2),
                            },
                        },
                        _ => status(id, 2),
                    }
                }
                READ => {
                    let handle = p.text().unwrap_or_default();
                    let offset =
                        u64::from_be_bytes(p.take(8).unwrap().try_into().unwrap()) as usize;
                    let want = p.int().unwrap_or(32768) as usize;
                    let mut fs = fs.lock().unwrap();
                    let node = match fs.handles.get(&handle) {
                        Some(MockHandle::File(path)) => fs.nodes.get(path),
                        _ => None,
                    };
                    match node {
                        Some(Node::File(c)) if offset < c.len() => {
                            let slice = &c.as_bytes()
                                [offset..(offset + want.min(fs.max_read)).min(c.len())];
                            let mut b = vec![];
                            string(&mut b, slice);
                            let len = slice.len();
                            fs.read_ranges.push((offset as u64, len));
                            packet(DATA, id, &b)
                        }
                        _ => status(id, 1),
                    }
                }
                WRITE => {
                    let handle = p.text().unwrap_or_default();
                    let _offset = p.take(8).unwrap();
                    let data = p.bytes().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    if let Some(MockHandle::File(path)) = fs.handles.get(&handle) {
                        let path = path.clone();
                        match fs.nodes.get_mut(&path) {
                            Some(Node::File(content)) => {
                                content.push_str(&String::from_utf8_lossy(&data));
                                if path.contains("/.ssh-as-")
                                    && let Some(target) = fs.swap_temp_after_write.take()
                                {
                                    fs.nodes.insert(path, Node::Link(target));
                                }
                                if let Some((path, node)) = fs.replace_after_write.take() {
                                    fs.nodes.insert(path, node);
                                }
                                status(id, 0)
                            }
                            _ => status(id, 2),
                        }
                    } else {
                        status(id, 2)
                    }
                }
                4 => {
                    let handle = p.text().unwrap_or_default();
                    fs.lock().unwrap().handles.remove(&handle);
                    status(id, 0)
                }
                9 => {
                    // SETSTAT chmod
                    let _path = p.text().unwrap_or_default();
                    let flags = p.int().unwrap_or(0);
                    let mode = p.int().unwrap_or(0);
                    assert_eq!(flags, 4);
                    assert!(mode <= 0o777);
                    status(id, 0)
                }
                14 => {
                    let path = p.text().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    match fs.resolve_parent(&path) {
                        Ok(real) => match fs.nodes.entry(real) {
                            std::collections::hash_map::Entry::Vacant(entry) => {
                                entry.insert(Node::Dir);
                                status(id, 0)
                            }
                            std::collections::hash_map::Entry::Occupied(_) => status(id, 4),
                        },
                        Err(_) => status(id, 2),
                    }
                }
                13 | 15 => {
                    let path = p.text().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    fs.nodes.remove(&path);
                    status(id, 0)
                }
                18 => {
                    let from = p.text().unwrap_or_default();
                    let to = p.text().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    match (fs.resolve_parent(&from), fs.resolve_parent(&to)) {
                        (Ok(real_from), Ok(real_to)) if !fs.nodes.contains_key(&real_to) => {
                            fs.rename_ops.push((from, to));
                            match fs.nodes.remove(&real_from) {
                                Some(n) => {
                                    fs.nodes.insert(real_to, n);
                                    status(id, 0)
                                }
                                None => status(id, 2),
                            }
                        }
                        _ => status(id, 4),
                    }
                }
                200 => {
                    // posix-rename@openssh.com
                    let _ext = p.text().unwrap_or_default();
                    let from = p.text().unwrap_or_default();
                    let to = p.text().unwrap_or_default();
                    let mut fs = fs.lock().unwrap();
                    match (fs.resolve_parent(&from), fs.resolve_parent(&to)) {
                        (Ok(real_from), Ok(real_to)) => {
                            fs.rename_ops.push((from, to));
                            match fs.nodes.remove(&real_from) {
                                Some(n) => {
                                    fs.nodes.insert(real_to, n);
                                    status(id, 0)
                                }
                                None => status(id, 2),
                            }
                        }
                        _ => status(id, 2),
                    }
                }
                _ => status(id, 8),
            };
            if stream.write_all(&reply).await.is_err() {
                break;
            }
        }
    }

    async fn mock_client(root: &str) -> (Sftp, Arc<Mutex<Fs>>) {
        let (client_end, server_end) = tokio::io::duplex(64 * 1024);
        let (cr, cw) = tokio::io::split(client_end);
        let fs = Arc::new(Mutex::new(Fs::new(root)));
        tokio::spawn(mock_server(server_end, fs.clone()));
        let mut client = Sftp {
            _child: None,
            io: ChannelIo::new(cw, cr),
            seq: 0,
            retry: None,
            device_root: Some(root.to_owned()),
            scope_root: None,
            interrupt_after: None,
        };
        client.request(1, &[], 2).await.unwrap();
        (client, fs)
    }

    fn read_action(path: &str) -> Action {
        Action::Read { path: path.into() }
    }

    fn write_action(path: &str, overwrite: bool) -> Action {
        Action::Write {
            path: path.into(),
            content: "updated".into(),
            overwrite,
        }
    }

    async fn query(client: &mut Sftp, line: &str) -> Result<Value> {
        let Some(policy::QueryPlan::File(query)) = policy::parse_query(line)? else {
            panic!("expected file query: {line}");
        };
        client.query_file(&query).await
    }

    #[tokio::test]
    async fn all_disk_keeps_guarded_io() -> Result<()> {
        let (mut client, _fs) = mock_client("/").await;
        client.agent(&Action::List { path: "/".into() }).await?;
        client
            .agent(&Action::Mkdir {
                path: "/demo".into(),
            })
            .await?;
        client.agent(&write_action("/etc/demo", false)).await?;
        client.agent(&write_action("/etc/demo", true)).await?;
        assert_eq!(
            client.agent(&read_action("/etc/demo")).await?["content"],
            "updated"
        );
        for cmd in [
            "head -n 1 /etc/demo",
            "tail -n 1 /etc/demo",
            "grep -F -n -m 200 updated /etc/demo",
        ] {
            query(&mut client, cmd).await?;
        }
        assert!(client.agent(&read_action("/etc/../demo")).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn mapped_roots_list_read_create_overwrite_and_mkdir() {
        for (configured, canonical) in [
            ("/tmp/app", "/private/tmp/app"),
            ("/var/www/app", "/mnt/data/www/app"),
        ] {
            let (mut client, fs) = mock_client(configured).await;
            {
                let mut fs = fs.lock().unwrap();
                for dir in [
                    "/private",
                    "/private/tmp",
                    "/var",
                    "/var/www",
                    "/mnt",
                    "/mnt/data",
                    "/mnt/data/www",
                    canonical,
                ] {
                    fs.nodes.insert(dir.into(), Node::Dir);
                }
                fs.nodes
                    .insert(configured.into(), Node::Link(canonical.into()));
                for (name, node) in [
                    ("visible.txt", Node::File("visible\n".into())),
                    ("inventories.PEM", Node::File("secret".into())),
                    (".env", Node::File("secret".into())),
                    ("bad\\name", Node::File("secret".into())),
                    ("shortcut", Node::Link(format!("{canonical}/visible.txt"))),
                    ("directory", Node::Dir),
                    ("sub", Node::Link(format!("{canonical}/directory"))),
                ] {
                    fs.nodes.insert(format!("{canonical}/{name}"), node);
                }
            }
            let listing = client
                .agent(&Action::List {
                    path: configured.into(),
                })
                .await
                .unwrap();
            assert_eq!(listing["path"], configured);
            let names: Vec<_> = listing["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["name"].as_str().unwrap())
                .collect();
            assert_eq!(names, ["directory", "visible.txt"]);
            let read = format!("{configured}/shortcut");
            assert_eq!(
                client.agent(&read_action(&read)).await.unwrap()["content"],
                "visible\n"
            );
            assert_eq!(
                query(&mut client, &format!("head -n 1 {read}"))
                    .await
                    .unwrap()["stdout"],
                "visible\n"
            );
            let target = format!("{configured}/sub/file.txt");
            for overwrite in [false, true] {
                client
                    .agent(&write_action(&target, overwrite))
                    .await
                    .unwrap();
            }
            client
                .agent(&Action::Mkdir {
                    path: format!("{configured}/sub/created"),
                })
                .await
                .unwrap();
            let fs = fs.lock().unwrap();
            assert!(
                matches!(fs.nodes.get(&format!("{canonical}/directory/file.txt")),
                Some(Node::File(content)) if content == "updated")
            );
            assert!(matches!(
                fs.nodes.get(&format!("{canonical}/directory/created")),
                Some(Node::Dir)
            ));
            assert_eq!(fs.rename_ops.len(), 2);
            assert!(fs.rename_ops.iter().all(|(from, to)| {
                from.starts_with(&format!("{canonical}/directory/.ssh-as-"))
                    && to == &format!("{canonical}/directory/file.txt")
            }));
            assert!(fs.handles.is_empty());
        }
    }

    #[tokio::test]
    async fn pooled_binding_rejects_root_drift_to_another_data_directory() {
        let (mut client, fs) = mock_client("/srv/app").await;
        let action = read_action("/srv/app/ok.txt");
        assert!(client.agent(&action).await.is_ok());
        {
            let mut fs = fs.lock().unwrap();
            fs.nodes.insert(
                "/srv/app2/ok.txt".into(),
                Node::File("outside original root".into()),
            );
            fs.nodes
                .insert("/srv/app".into(), Node::Link("/srv/app2".into()));
            fs.read_ranges.clear();
        }
        assert!(
            client
                .agent(&action)
                .await
                .unwrap_err()
                .to_string()
                .contains("根目录已变化")
        );
        assert!(
            query(&mut client, "tail -n 1 /srv/app/ok.txt")
                .await
                .is_err()
        );
        let fs = fs.lock().unwrap();
        assert!(fs.read_ranges.is_empty());
        assert!(fs.handles.is_empty());
    }

    #[tokio::test]
    async fn canonical_root_rejects_system_and_credential_directories() {
        for root in [
            "/",
            "/etc/app",
            "/proc/app",
            "/sys/app",
            "/dev/app",
            "/private/etc/app",
            "/srv/.SSH",
            "/srv/Secrets.PEM",
        ] {
            let (mut client, fs) = mock_client("/srv/app").await;
            {
                let mut fs = fs.lock().unwrap();
                fs.nodes.insert(root.into(), Node::Dir);
                fs.nodes.insert("/srv/app".into(), Node::Link(root.into()));
            }
            let action = Action::List {
                path: "/srv/app".into(),
            };
            assert!(client.agent(&action).await.is_err(), "{root}");
            assert!(client.scope_root.is_none(), "{root}");
            assert!(fs.lock().unwrap().handles.is_empty());
        }
    }

    #[tokio::test]
    async fn real_components_block_sensitive_file_and_parent_aliases() {
        let (mut client, fs) = mock_client("/srv/app").await;
        let names = [
            ".env",
            "server.PEM",
            "server.Key",
            "ID_RSA",
            "id_ed25519",
            "Authorized_Keys",
            "Passwd",
            "Shadow",
            "SuDoErS",
            ".ssh-as-foreign.part",
        ];
        {
            let mut fs = fs.lock().unwrap();
            for (i, name) in names.iter().enumerate() {
                let real = format!("/srv/app/{name}");
                fs.nodes.insert(real.clone(), Node::File("secret".into()));
                fs.nodes
                    .insert(format!("/srv/app/alias{i}"), Node::Link(real));
            }
            fs.nodes.insert("/srv/app/.ssh".into(), Node::Dir);
            fs.nodes
                .insert("/srv/app/.ssh/text".into(), Node::File("secret".into()));
            fs.nodes
                .insert("/srv/app/linked".into(), Node::Link("/srv/app/.ssh".into()));
        }
        for i in 0..names.len() {
            let alias = format!("/srv/app/alias{i}");
            assert!(client.agent(&read_action(&alias)).await.is_err(), "{alias}");
        }
        assert!(
            client
                .agent(&read_action("/srv/app/linked/text"))
                .await
                .is_err()
        );
        assert!(
            client
                .agent(&Action::Mkdir {
                    path: "/srv/app/linked/new".into()
                })
                .await
                .is_err()
        );
        assert!(
            client
                .agent(&write_action("/srv/app/linked/new", false))
                .await
                .is_err()
        );
        assert!(
            query(&mut client, "grep -F -n -m 200 secret /srv/app/linked/text")
                .await
                .is_err()
        );
        assert!(
            query(&mut client, "tail -n 1 /srv/app/alias0")
                .await
                .is_err()
        );
        for command in [
            "head -n 1 /srv/app2/secret.txt",
            "head -n 1 /srv/app/escape.txt",
            "head -n 1 /srv/app/./ok.txt",
        ] {
            if let Some(policy::QueryPlan::File(file)) = policy::parse_query(command).ok().flatten()
            {
                assert!(client.query_file(&file).await.is_err(), "{command}");
            } else {
                assert!(policy::parse_query(command).is_err(), "{command}");
            }
        }
        let fs = fs.lock().unwrap();
        assert!(fs.read_ranges.is_empty());
        assert!(fs.handles.is_empty());
    }

    #[tokio::test]
    async fn create_requires_explicit_missing_status_and_rejects_dangling_links() {
        let (mut client, fs) = mock_client("/srv/app").await;
        {
            let mut fs = fs.lock().unwrap();
            fs.nodes.insert(
                "/srv/app/dangling".into(),
                Node::Link("/srv/app/absent".into()),
            );
            fs.denied.insert((16, "/srv/app/denied-realpath".into()), 3);
            fs.denied.insert((7, "/srv/app/denied-lstat".into()), 3);
            fs.denied.insert((7, "/srv/app/failed-lstat".into()), 4);
        }
        for (path, code) in [
            ("denied-realpath", 3),
            ("denied-lstat", 3),
            ("failed-lstat", 4),
        ] {
            let path = format!("/srv/app/{path}");
            let err = client.agent(&write_action(&path, false)).await.unwrap_err();
            assert_eq!(err.downcast_ref::<SftpStatus>().unwrap().0, code);
            let err = client.agent(&Action::Mkdir { path }).await.unwrap_err();
            assert_eq!(err.downcast_ref::<SftpStatus>().unwrap().0, code);
        }
        for overwrite in [false, true] {
            assert!(
                client
                    .agent(&write_action("/srv/app/dangling", overwrite))
                    .await
                    .is_err()
            );
        }
        assert!(
            client
                .agent(&write_action("/srv/app/inner_link", true))
                .await
                .is_err()
        );
        assert!(
            client
                .agent(&write_action("/srv/app/new.txt", false))
                .await
                .is_ok()
        );
        let fs = fs.lock().unwrap();
        assert!(!fs.nodes.contains_key("/srv/app/absent"));
        assert!(matches!(
            fs.nodes.get("/srv/app/dangling"),
            Some(Node::Link(_))
        ));
        assert_eq!(fs.rename_ops.len(), 1);
        assert!(fs.handles.is_empty());
    }

    #[tokio::test]
    async fn original_alias_is_rechecked_after_open() {
        let (mut client, fs) = mock_client("/srv/app").await;
        {
            let mut fs = fs.lock().unwrap();
            fs.nodes
                .insert("/srv/app/other.txt".into(), Node::File("other".into()));
            fs.swap_on_open.push((
                "/srv/app/ok.txt".into(),
                "/srv/app/inner_link".into(),
                "/srv/app/other.txt".into(),
            ));
        }
        assert!(
            client
                .agent(&read_action("/srv/app/inner_link"))
                .await
                .is_err()
        );
        let fs = fs.lock().unwrap();
        assert!(fs.handles.is_empty());
        assert!(fs.read_ranges.is_empty());
    }

    #[tokio::test]
    async fn live_log_open_requires_credible_attributes() {
        let (mut client, fs) = mock_client("/srv/app").await;
        let path = "/srv/app/ok.txt";
        for (handle_time, path_time, handle_size, path_size, ok) in [
            (Some(100), Some(101), Some(4), Some(5), true),
            (Some(100), Some(105), Some(5), Some(5), true),
            (Some(0), Some(0), Some(5), Some(5), true),
            (Some(100), Some(99), Some(5), Some(5), false),
            (Some(100), Some(106), Some(5), Some(5), false),
            (Some(100), Some(101), Some(6), Some(5), false),
            (Some(100), Some(101), None, Some(5), false),
            (Some(100), Some(101), Some(5), None, false),
            (None, Some(0), Some(5), Some(5), false),
            (Some(0), None, Some(5), Some(5), false),
            (None, None, Some(5), Some(5), false),
        ] {
            {
                let mut fs = fs.lock().unwrap();
                fs.handle_attrs.insert(
                    path.into(),
                    Attrs {
                        size: handle_size,
                        mode: FILE,
                        mtime: handle_time,
                    },
                );
                fs.path_attrs.insert(
                    path.into(),
                    Attrs {
                        size: path_size,
                        mode: FILE,
                        mtime: path_time,
                    },
                );
            }
            assert_eq!(
                client.agent(&read_action(path)).await.is_ok(),
                ok,
                "{handle_time:?} {path_time:?} {handle_size:?} {path_size:?}"
            );
            assert!(fs.lock().unwrap().handles.is_empty());
        }
        fs.lock().unwrap().handle_attrs.insert(
            path.into(),
            Attrs {
                size: Some(5),
                mode: DIR,
                mtime: Some(100),
            },
        );
        assert!(client.agent(&read_action(path)).await.is_err());
        assert!(fs.lock().unwrap().handles.is_empty());
    }

    #[tokio::test]
    async fn only_exclusive_upload_owns_its_temporary_path() {
        let (mut client, fs) = mock_client("/srv/app").await;
        fs.lock().unwrap().collide_temp = true;
        assert!(
            client
                .agent(&write_action("/srv/app/new.txt", false))
                .await
                .is_err()
        );
        let foreign_temp = {
            let fs = fs.lock().unwrap();
            fs.nodes
                .iter()
                .find_map(|(path, node)| {
                    matches!(node,
                Node::File(content) if content == "someone else's upload")
                    .then(|| path.clone())
                })
                .unwrap()
        };
        assert!(client.agent(&read_action(&foreign_temp)).await.is_err());
        assert!(
            client
                .agent(&write_action(&foreign_temp, true))
                .await
                .is_err()
        );
        assert!(client.change("delete", &foreign_temp, "").await.is_err());
        fs.lock().unwrap().swap_temp_after_write = Some("/srv/app/ok.txt".into());
        assert!(
            client
                .agent(&write_action("/srv/app/new.txt", false))
                .await
                .is_err()
        );
        let fs = fs.lock().unwrap();
        assert!(
            matches!(fs.nodes.get(&foreign_temp), Some(Node::File(text)) if text == "someone else's upload")
        );
        assert!(
            matches!(fs.nodes.get("/srv/app/ok.txt"), Some(Node::File(text)) if text == "hello")
        );
        assert!(!fs.nodes.contains_key("/srv/app/new.txt"));
        assert!(fs.rename_ops.is_empty());
        assert!(fs.handles.is_empty());
    }

    #[tokio::test]
    async fn overwrite_rechecks_destination_and_cleans_its_temporary_file() {
        let (mut client, fs) = mock_client("/srv/app").await;
        fs.lock().unwrap().replace_after_write = Some((
            "/srv/app/ok.txt".into(),
            Node::Link("/tmp/outside.txt".into()),
        ));
        assert!(
            client
                .agent(&write_action("/srv/app/ok.txt", true))
                .await
                .is_err()
        );
        let fs = fs.lock().unwrap();
        assert!(
            matches!(fs.nodes.get("/tmp/outside.txt"), Some(Node::File(text)) if text == "outside")
        );
        assert!(matches!(
            fs.nodes.get("/srv/app/ok.txt"),
            Some(Node::Link(_))
        ));
        assert!(!fs.nodes.keys().any(|path| path.contains("/.ssh-as-")));
        assert!(fs.rename_ops.is_empty());
        assert!(fs.handles.is_empty());
    }

    #[tokio::test]
    async fn queries_preserve_lines_and_match_unterminated_last_line() {
        let (mut client, fs) = mock_client("/srv/app").await;
        {
            let mut fs = fs.lock().unwrap();
            fs.nodes.insert(
                "/srv/app/log".into(),
                Node::File("你好\n\nerror\nlast error".into()),
            );
            fs.nodes
                .insert("/srv/app/empty".into(), Node::File(String::new()));
            fs.max_read = 3; // Split UTF-8 characters, tokens and lines across READ replies.
        }
        for (line, stdout, code) in [
            ("head -n 2 /srv/app/log", "你好\n\n", 0),
            ("head -n 500 /srv/app/log", "你好\n\nerror\nlast error", 0),
            ("tail -n 2 /srv/app/log", "error\nlast error", 0),
            ("tail -n 3 /srv/app/log", "\nerror\nlast error", 0),
            ("tail -n 1 /srv/app/empty", "", 0),
            ("head -n 1 /srv/app/empty", "", 0),
            (
                "grep -F -n -m 200 error /srv/app/log",
                "3:error\n4:last error\n",
                0,
            ),
            ("grep -F -n -m 200 ERROR /srv/app/log", "", 1),
            ("grep -F -n -m 200 error /srv/app/empty", "", 1),
        ] {
            let result = query(&mut client, line).await.unwrap();
            assert_eq!(
                result,
                json!({"stdout":stdout,"stderr":"","exitCode":code,"truncated":false}),
                "{line}"
            );
            assert!(fs.lock().unwrap().handles.is_empty());
        }
    }

    #[tokio::test]
    async fn grep_distinguishes_exact_match_limit_from_truncation() {
        let (mut client, fs) = mock_client("/srv/app").await;
        for n in [200, 201] {
            fs.lock()
                .unwrap()
                .nodes
                .insert("/srv/app/log".into(), Node::File("skip\nERROR\n".repeat(n)));
            let result = query(&mut client, "grep -F -n -m 200 ERROR /srv/app/log")
                .await
                .unwrap();
            let output = result["stdout"].as_str().unwrap();
            assert!(output.starts_with("2:ERROR\n"));
            assert!(output.ends_with("400:ERROR\n"));
            assert_eq!(output.lines().count(), 200);
            assert_eq!(result["truncated"], n > 200);
            assert_eq!(result["exitCode"], 0);
            assert!(fs.lock().unwrap().handles.is_empty());
        }
    }

    #[tokio::test]
    async fn queries_bound_scan_and_keep_output_on_utf8_boundaries() {
        let (mut client, fs) = mock_client("/srv/app").await;
        let long = format!("a{}", "好".repeat(QUERY_SCAN_LIMIT / 3 + 10));
        fs.lock()
            .unwrap()
            .nodes
            .insert("/srv/app/log".into(), Node::File(format!("{long}\nlast\n")));
        let result = query(&mut client, "head -n 1 /srv/app/log").await.unwrap();
        let output = result["stdout"].as_str().unwrap();
        assert!(output.starts_with("a好") && output.ends_with('好'));
        assert!(output.len() <= QUERY_OUTPUT_LIMIT);
        assert!(result["stderr"].as_str().unwrap().contains("64 KiB"));
        assert!(result["stderr"].as_str().unwrap().contains("4 MiB"));
        {
            let mut fs = fs.lock().unwrap();
            assert_eq!(
                fs.read_ranges.drain(..).map(|(_, len)| len).sum::<usize>(),
                QUERY_SCAN_LIMIT
            );
        }
        let result = query(&mut client, "tail -n 1 /srv/app/log").await.unwrap();
        assert_eq!(result["stdout"], "last\n");
        assert_eq!(result["truncated"], false);
        {
            let mut fs = fs.lock().unwrap();
            assert_eq!(fs.read_ranges.len(), 1);
            assert!(fs.read_ranges.pop().unwrap().0 > 0);
        }
        let result = query(&mut client, "tail -n 2 /srv/app/log").await.unwrap();
        assert_eq!(result["stdout"], "last\n");
        assert_eq!(result["truncated"], true);
        assert!(result["stderr"].as_str().unwrap().contains("4 MiB"));
        let result = query(&mut client, "grep -F -n -m 200 missing /srv/app/log")
            .await
            .unwrap();
        assert_eq!(result["stdout"], "");
        assert_eq!(result["exitCode"], 0);
        assert_eq!(result["truncated"], true);
        assert!(result["stderr"].as_str().unwrap().contains("4 MiB"));
        assert!(fs.lock().unwrap().handles.is_empty());
    }

    #[tokio::test]
    async fn query_closes_handles_on_binary_missing_size_and_shortened_files() {
        let (mut client, fs) = mock_client("/srv/app").await;
        fs.lock()
            .unwrap()
            .nodes
            .insert("/srv/app/binary".into(), Node::File("text\0text".into()));
        assert!(
            query(&mut client, "head -n 1 /srv/app/binary")
                .await
                .is_err()
        );
        assert!(fs.lock().unwrap().handles.is_empty());
        for size in [None, Some(10)] {
            fs.lock().unwrap().handle_attrs.insert(
                "/srv/app/ok.txt".into(),
                Attrs {
                    size,
                    mode: FILE,
                    mtime: Some(100),
                },
            );
            assert!(
                query(&mut client, "tail -n 1 /srv/app/ok.txt")
                    .await
                    .is_err()
            );
            assert!(fs.lock().unwrap().handles.is_empty());
        }
    }

    #[tokio::test]
    async fn agent_realpath_blocks_symlink_escape_dotdot_and_prefix_sibling() {
        let (mut client, _fs) = mock_client("/srv/app").await;
        // Legitimate operations inside root work (including symlinks resolving inside root).
        assert_eq!(
            client
                .agent(&Action::Read {
                    path: "/srv/app/ok.txt".into()
                })
                .await
                .unwrap()["content"],
            "hello"
        );
        assert_eq!(
            client
                .agent(&Action::Read {
                    path: "/srv/app/inner_link".into()
                })
                .await
                .unwrap()["content"],
            "hello"
        );
        let listed = client
            .agent(&Action::List {
                path: "/srv/app".into(),
            })
            .await
            .unwrap();
        assert_eq!(listed["path"], "/srv/app");
        assert!(
            listed["entries"]
                .as_array()
                .unwrap()
                .iter()
                .all(|e| e["link"] == false)
        );

        for bad in [
            "/srv/app/escape.txt",
            "/srv/app/out_dir/secret.txt",
            "/srv/app/../app2/secret.txt",
            "/srv/app2/secret.txt",
            "/srv/app2",
            "/srv/ap",
        ] {
            let r = client.agent(&Action::Read { path: bad.into() }).await;
            assert!(r.is_err(), "should deny read {bad}: {r:?}");
        }
        for bad in ["/srv/app2", "/srv/app/../app2", "/etc"] {
            assert!(
                client
                    .agent(&Action::List { path: bad.into() })
                    .await
                    .is_err(),
                "should deny list {bad}"
            );
        }
        // Root itself: list allowed, overwrite / mkdir refused.
        assert!(
            client
                .agent(&Action::List {
                    path: "/srv/app".into()
                })
                .await
                .is_ok()
        );
        assert!(
            client
                .agent(&Action::Write {
                    path: "/srv/app".into(),
                    content: "x".into(),
                    overwrite: true,
                })
                .await
                .is_err()
        );
        assert!(
            client
                .agent(&Action::Mkdir {
                    path: "/srv/app".into()
                })
                .await
                .is_err()
        );
        // Writes through escaping parent or onto symlink escaping root are denied and do not touch outside files.
        assert!(
            client
                .agent(&Action::Write {
                    path: "/srv/app/out_dir/new.txt".into(),
                    content: "pwn".into(),
                    overwrite: false,
                })
                .await
                .is_err()
        );
        assert!(
            client
                .agent(&Action::Write {
                    path: "/srv/app/escape.txt".into(),
                    content: "pwn".into(),
                    overwrite: true,
                })
                .await
                .is_err()
        );
        // Legitimate create + overwrite + mkdir inside root succeed.
        assert!(
            client
                .agent(&Action::Write {
                    path: "/srv/app/new.txt".into(),
                    content: "new".into(),
                    overwrite: false,
                })
                .await
                .is_ok()
        );
        assert!(
            client
                .agent(&Action::Mkdir {
                    path: "/srv/app/sub".into(),
                })
                .await
                .is_ok()
        );
        // Root replaced by symlink to outside is also caught.
        {
            let mut fs = _fs.lock().unwrap();
            fs.nodes
                .insert("/srv/app".into(), Node::Link("/srv/app2".into()));
        }
        assert!(
            client
                .agent(&Action::Read {
                    path: "/srv/app/ok.txt".into()
                })
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn toctou_symlink_swap_after_open_or_before_open_is_refused() {
        let (mut client, fs) = mock_client("/srv/app").await;
        // Bind scope and open a good file first.
        let r0 = client
            .agent(&Action::Read {
                path: "/srv/app/ok.txt".into(),
            })
            .await;
        assert!(r0.is_ok(), "initial read failed: {r0:?}");

        // Case 1: path is swapped to an outside symlink just when OPEN happens.
        {
            let mut f = fs.lock().unwrap();
            f.nodes.remove("/srv/app/ok.txt");
            f.nodes
                .insert("/srv/app/ok.txt".into(), Node::File("hello".into()));
            f.swap_on_open.push((
                "/srv/app/ok.txt".into(),
                "/srv/app/ok.txt".into(),
                "/etc/passwd".into(),
            ));
        }
        // guard_existing resolves path -> /srv/app/ok.txt, handle opens it (or follows replaced link),
        // then post-open guard_existing re-resolves and catches /etc/passwd.
        let res = client
            .agent(&Action::Read {
                path: "/srv/app/ok.txt".into(),
            })
            .await;
        assert!(res.is_err(), "TOCTOU swap must be rejected: {res:?}");
    }

    #[tokio::test]
    async fn unrestricted_desktop_client_is_unchanged() {
        let (mut client, _fs) = mock_client("/srv/app").await;
        client.device_root = None;
        client.scope_root = None;
        let l0 = client.list("/srv/app2").await;
        assert!(l0.is_ok(), "list failed: {l0:?}");
        assert_eq!(
            client
                .read("/tmp/outside.txt", None, 1024, |_| Ok(()))
                .await
                .unwrap()["content"],
            "outside"
        );
    }
}

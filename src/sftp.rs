use crate::{
    policy::Action,
    ssh,
    store::{Device, uid},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    process::{Child, ChildStdin, ChildStdout},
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
        let flags = self.int()?;
        let size = if flags & 1 != 0 {
            u64::from_be_bytes(self.take(8)?.try_into()?)
        } else {
            0
        };
        if flags & 2 != 0 {
            self.take(8)?;
        }
        let mode = if flags & 4 != 0 { self.int()? } else { 0 };
        let time = if flags & 8 != 0 {
            self.int()?;
            self.int()?
        } else {
            0
        };
        if flags & 0x80000000 != 0 {
            for _ in 0..self.int()? {
                self.bytes()?;
                self.bytes()?;
            }
        }
        Ok((size, mode, time))
    }
    fn check(&mut self, expected: u8) -> Result<bool> {
        if self.kind == STATUS {
            let code = self.int()?;
            if code == 1 && matches!(expected, DATA | NAME) {
                return Ok(false);
            }
            if code != 0 {
                bail!("SFTP {code} · {}", self.text().unwrap_or_default())
            }
        }
        ensure!(self.kind == expected, "SFTP 响应类型异常");
        Ok(true)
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
    _child: Child,
    input: ChildStdin,
    output: ChildStdout,
    seq: u32,
    retry: Option<(Device, String)>,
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
            input: child.stdin.take().unwrap(),
            output: child.stdout.take().unwrap(),
            _child: child,
            seq: 0,
            retry: None,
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
    async fn reconnect_once(&mut self, error: anyhow::Error) -> Result<()> {
        if !(error.is::<std::io::Error>() || error.is::<tokio::time::error::Elapsed>()) {
            return Err(error);
        }
        let Some((dev, secret)) = self.retry.take() else {
            return Err(error);
        };
        *self = Self::connect(&dev, &secret)
            .await
            .context("断点续传连接失败")?;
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
        let len = self.output.read_u32().await?;
        ensure!((5..=2_000_000).contains(&len), "远端未正确响应 SFTP");
        let kind = self.output.read_u8().await?;
        let id = self.output.read_u32().await?;
        let mut data = vec![0; len as usize - 5];
        self.output.read_exact(&mut data).await?;
        Ok((id, Packet { kind, data, pos: 0 }))
    }
    async fn request(&mut self, op: u8, body: &[u8], expected: u8) -> Result<Packet> {
        timeout(Duration::from_secs(30), async {
            let mut batch = Vec::with_capacity(body.len() + 9);
            let id = self.append_request(&mut batch, op, body);
            self.input.write_all(&batch).await?;
            self.input.flush().await?;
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
            self.input.write_all(batch).await?;
            self.input.flush().await?;
            let mut packets = std::collections::HashMap::new();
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
        timeout(Duration::from_secs(30), async {
            let mut body = vec![];
            string(&mut body, path.as_bytes());
            let mut batch = vec![];
            let real_id = self.append_request(&mut batch, 16, &body);
            let open_id = self.append_request(&mut batch, 11, &body);
            self.input.write_all(&batch).await?;
            self.input.flush().await?;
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
            Ok((real.text()?, handle.bytes()?))
        })
        .await
        .context("打开目录超时，请重试")?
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
        let mut entries = Vec::new();
        let mut real = self.path(16, path, NAME).await?;
        ensure!(real.int()? == 1, "无法解析目录路径");
        let resolved = real.text()?;
        let handle = self.path(11, &resolved, HANDLE).await?.bytes()?;
        self.read_directory(&handle, |page| entries.extend_from_slice(page))
            .await?;
        Ok(json!({"path":resolved,"entries":entries}))
    }
    pub async fn list_pages(
        &mut self,
        path: &str,
        mut deliver: impl FnMut(&str, &[Value]),
    ) -> Result<String> {
        let (resolved, handle) = self.open_directory(path).await?;
        self.read_directory(&handle, |page| deliver(&resolved, page))
            .await?;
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
        let mut prefix = self.handle(path, 1).await?;
        let initial = if self.retry.is_some() && local.is_some() {
            self.request(8, &prefix, ATTRS).await?.attrs()?.into()
        } else {
            None
        };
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
                    prefix = self.handle(path, 1).await?;
                    let current = self.request(8, &prefix, ATTRS).await?.attrs()?;
                    ensure!(
                        initial == Some(current)
                            && current.1 & 0o170000 == FILE
                            && current.2 > 0
                            && offset <= current.0,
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
        self.request(4, &prefix, STATUS).await?;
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
        let temp = format!(
            "{}/.ssh-as-{}.part",
            parent(path)?.trim_end_matches('/'),
            uid()
        );
        let mode = if overwrite {
            let (_, mode, _) = self.path(7, path, ATTRS).await?.attrs()?;
            ensure!(mode & 0o170000 == FILE, "仅允许替换普通文件");
            Some(mode & 0o777)
        } else {
            None
        };
        let mut prefix = self.handle(&temp, 2 | 8 | 32).await?;
        let result = async {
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
                        let (len, mode, _) = self.path(7, &temp, ATTRS).await?.attrs()?;
                        ensure!(
                            mode & 0o170000 == FILE && (start..=offset).contains(&len),
                            "上传暂存文件已变化，请重新传输"
                        );
                        prefix = self.handle(&temp, 2).await?;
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
            self.request(4, &prefix, STATUS).await?;
            progress(offset)?;
            if let Some(mode) = mode {
                self.change("chmod", &temp, &format!("{:o}", mode & 0o777))
                    .await?;
                // Compare just before rename. SFTP has no atomic compare-and-swap.
                if let Some(expected) = expected {
                    let (_, kind, _) = self.path(7, path, ATTRS).await?.attrs()?;
                    ensure!(kind & 0o170000 == FILE, "远端文件类型已变更");
                    let current = self.read(path, None, TEXT_LIMIT, |_| Ok(())).await?;
                    ensure!(
                        text_revision(current["content"].as_str().context("读取文本失败")?)
                            == expected,
                        "远端内容已更改，未覆盖。请复制保留本地修改后重新打开"
                    );
                }
                let mut buf = vec![];
                string(&mut buf, b"posix-rename@openssh.com");
                string(&mut buf, temp.as_bytes());
                string(&mut buf, path.as_bytes());
                self.request(200, &buf, STATUS)
                    .await
                    .context("远端无法原子替换，原文件已保留")?;
            } else {
                self.change("rename", &temp, path)
                    .await
                    .context("无法创建文件，目标可能已经存在")?;
            }
            Ok(json!({"size":offset}))
        }
        .await;
        if result.is_err() {
            let _ = self.change("delete", &temp, "").await;
        }
        result
    }
    pub async fn change(&mut self, op: &str, path: &str, to: &str) -> Result<Value> {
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
                self.check_components(path, DIR).await?;
                let mut listing = self.list(path).await?;
                ensure!(listing["path"] == *path, "目录已变化");
                let entries = listing["entries"].as_array_mut().unwrap();
                entries.retain(|entry| {
                    entry["link"] == false
                        && crate::policy::check_path(&format!(
                            "{path}/{}",
                            entry["name"].as_str().unwrap()
                        ))
                        .is_ok()
                });
                let truncated = entries.len() > 300;
                entries.truncate(300);
                listing["truncated"] = json!(truncated);
                Ok(listing)
            }
            Action::Read { path } => {
                self.check_components(path, FILE).await?;
                self.read(path, None, 65536, |_| Ok(())).await
            }
            Action::Write {
                path,
                content,
                overwrite,
            } => {
                self.check_components(
                    if *overwrite { path } else { parent(path)? },
                    if *overwrite { FILE } else { DIR },
                )
                .await?;
                self.write(path, None, content, *overwrite, None, |_| Ok(()))
                    .await
            }
            Action::Mkdir { path } => {
                self.check_components(parent(path)?, DIR).await?;
                self.change("mkdir", path, "").await
            }
            Action::ContainerFile { .. } | Action::Exec { .. } | Action::DockerQuery { .. } => {
                bail!("错误的 SFTP 操作")
            }
        }
    }
}
fn parent(path: &str) -> Result<&str> {
    Path::new(path)
        .parent()
        .and_then(|dir| dir.to_str())
        .context("路径无效")
}

#[cfg(test)]
mod tests {
    use super::connection_hint;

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
}

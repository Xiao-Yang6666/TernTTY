use crate::{Device, policy, providers};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Search,
    Summary,
    Context,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    pub container: String,
    #[serde(default = "hour")]
    since: String,
    #[serde(default = "scan_limit")]
    tail: u16,
    #[serde(default)]
    levels: Vec<String>,
    #[serde(default)]
    keyword: String,
    #[serde(default)]
    context: Option<u8>,
    #[serde(default)]
    limit: Option<u8>,
}
fn hour() -> String {
    "1h".into()
}
fn scan_limit() -> u16 {
    10000
}
const LEVELS: [&str; 6] = ["ERROR", "FATAL", "WARN", "INFO", "DEBUG", "OTHER"];
const PROGRAM: &str = include_str!("docker_logs.py");

impl Mode {
    pub fn fields(self) -> Value {
        let mut f = json!({
            "container":{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$"},
            "since":{"type":"string","pattern":"^[1-9][0-9]{0,4}[smh]$","default":"1h","description":"相对时间，最多 24h"},
            "levels":{"type":"array","uniqueItems":true,"maxItems":6,"items":{"enum":LEVELS},"description":"多个级别取并集，省略时不限"},
            "keyword":{"type":"string","maxLength":128,"description":"不区分大小写的字面文本，与级别同时匹配"},
            "tail":{"type":"integer","minimum":1,"maximum":10000,"default":10000,"description":"时间范围内最多扫描的末尾行数"}
        });
        if self != Self::Summary {
            f["context"] = json!({"type":"integer","minimum":if self==Self::Context{1}else{0},"maximum":20,"default":if self==Self::Context{5}else{0}});
            f["limit"] = json!({"type":"integer","minimum":1,"maximum":100,"default":if self==Self::Context{1}else{50},"description":"最多返回最近多少处命中"});
        }
        f
    }
    pub fn title(self) -> &'static str {
        match self {
            Self::Search => "搜索 Docker 日志",
            Self::Summary => "统计 Docker 日志级别、异常和重复告警",
            Self::Context => "查看 Docker 匹配行及前后上下文",
        }
    }
}

impl Query {
    pub fn check(&self, mode: Mode) -> Result<()> {
        ensure!(
            policy::container_name(&self.container),
            "容器名称或 ID 无效"
        );
        let (number, max) = ["h", "m", "s"]
            .into_iter()
            .zip([24, 1440, 86400])
            .find_map(|(unit, max)| self.since.strip_suffix(unit).map(|n| (n, max)))
            .context("时间单位仅支持 s、m 和 h")?;
        ensure!(
            number.len() <= 5
                && !number.starts_with('0')
                && number.bytes().all(|b| b.is_ascii_digit())
                && number.parse::<u32>().is_ok_and(|v| (1..=max).contains(&v)),
            "时间范围应在 1s 到 24h 之间"
        );
        ensure!(
            (1..=10000).contains(&self.tail),
            "扫描行数应在 1 到 10000 之间"
        );
        ensure!(
            self.keyword.chars().count() <= 128 && !self.keyword.chars().any(char::is_control),
            "关键词不能包含控制字符或超过 128 个字符"
        );
        ensure!(
            self.levels.len() <= LEVELS.len()
                && self
                    .levels
                    .iter()
                    .enumerate()
                    .all(|(i, l)| LEVELS.contains(&l.as_str()) && !self.levels[..i].contains(l)),
            "日志级别无效或重复"
        );
        ensure!(
            self.limit.is_none_or(|n| (1..=100).contains(&n))
                && self.context.is_none_or(|n| n <= 20),
            "返回上限为 100 处，上下文最多 20 行"
        );
        ensure!(
            mode != Mode::Summary || (self.limit.is_none() && self.context.is_none()),
            "统计不接受 limit 和 context"
        );
        ensure!(
            mode != Mode::Context || self.context != Some(0),
            "上下文至少 1 行"
        );
        Ok(())
    }
    fn radius(&self, mode: Mode) -> u8 {
        self.context
            .unwrap_or(if mode == Mode::Context { 5 } else { 0 })
    }
    pub fn summary(&self, mode: Mode) -> String {
        format!(
            "{} · {} · 近 {} · 最多 {} 行 · {} · 上下文 ±{}",
            mode.title(),
            self.container,
            self.since,
            self.tail,
            if self.levels.is_empty() {
                "全部".to_owned()
            } else {
                self.levels.join("/")
            },
            self.radius(mode)
        )
    }
    pub async fn run(&self, mode: Mode, dev: &Device, secret: &str) -> Result<Value> {
        self.check(mode)?;
        let mut data = serde_json::to_value(self)?;
        data["mode"] = json!(mode);
        data["context"] = json!(self.radius(mode));
        data["limit"] = json!(
            self.limit
                .unwrap_or(if mode == Mode::Context { 1 } else { 50 })
        );
        // Only the fixed host program is shell-quoted. All query data travels over stdin.
        let mut cmd = crate::ssh::command(dev, secret, false)?;
        cmd.arg(&dev.host).arg(format!(
            "/usr/bin/python3 -I -B -S -c '{}'",
            PROGRAM.replace('\'', "'\\''")
        ));
        let (out, _, status) =
            providers::run_input(cmd, 35, Some(serde_json::to_vec(&data)?)).await?;
        match status {
            0 => (),
            42 => anyhow::bail!("日志超过 16 MiB，请缩短时间或降低扫描行数"),
            43 => anyhow::bail!("Docker 日志不可用，请检查容器、日志驱动与访问权限"),
            127 => anyhow::bail!("远端分析需要 /usr/bin/python3，仍可查看最近日志"),
            255 => anyhow::bail!("SSH 连接失败，请检查认证与主机指纹"),
            _ => {
                anyhow::bail!("远端分析失败，请检查 Python 3 与 /usr/bin/docker（退出码 {status}）")
            }
        }
        ensure!(out.len() <= 65536, "结果超过 64 KiB，请减少命中数");
        let result: Value = serde_json::from_str(&out).context("远端日志结果格式错误")?;
        ensure!(
            result["scanned"]
                .as_u64()
                .is_some_and(|n| n <= self.tail as u64)
                && result["rows"].is_array()
                && result["truncated"].is_boolean(),
            "远端未返回有效结果"
        );
        Ok(result)
    }
}

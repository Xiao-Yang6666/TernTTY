use crate::store::{Access, Device, Mode};
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};

pub const READ: &[&str] = &[
    "pwd",
    "whoami",
    "id",
    "hostname",
    "uname",
    "uname -a",
    "uname -s",
    "uptime",
    "date",
    "df -h",
    "free -h",
    "ls",
    "ls -la",
    "ls -l",
    "ls -a",
    "ps",
    "ps aux",
    "docker ps",
    "docker ps -a",
    "docker ps --all",
    "docker container ls",
    "docker container ls -a",
    "docker images",
    "docker image ls",
    "docker stats --no-stream",
    "docker version",
    "docker system df",
    "docker network ls",
    "docker volume ls",
];
pub const LOGS: &str = "docker logs <container>";
pub const STATS: &str = "docker stats --no-stream <container>";
pub fn templates() -> Vec<&'static str> {
    READ.iter().copied().chain([LOGS, STATS]).collect()
}
pub const MANAGE: &[&str] = &[
    "systemctl restart",
    "systemctl start",
    "systemctl stop",
    "systemctl reload",
    "docker restart",
    "docker start",
    "docker stop",
];

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Risk {
    Query,
    Change,
    Service,
    Overwrite,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    #[serde(skip_deserializing)]
    ContainerFile {
        container: String,
        action: Box<Action>,
        expected: Option<String>,
    },
    #[serde(skip_deserializing)]
    DockerQuery {
        mode: crate::docker_logs::Mode,
        query: crate::docker_logs::Query,
    },
    Exec {
        command: String,
    },
    List {
        path: String,
    },
    Read {
        path: String,
    },
    Write {
        path: String,
        content: String,
        #[serde(default)]
        overwrite: bool,
    },
    Mkdir {
        path: String,
    },
}

impl Action {
    pub fn summary(&self) -> String {
        match self {
            Self::ContainerFile {
                container, action, ..
            } => format!("容器 {container} · {}", action.summary()),
            Self::DockerQuery { mode, query } => query.summary(*mode),
            Self::Exec { command } => command.chars().take(512).collect(),
            Self::List { path } => format!("列目录 {path}"),
            Self::Read { path } => format!("读取 {path}"),
            Self::Write {
                path,
                content,
                overwrite,
            } => format!(
                "{} {path} · {} B",
                if *overwrite { "覆盖" } else { "新建" },
                content.len()
            ),
            Self::Mkdir { path } => format!("建目录 {path}"),
        }
    }
    pub fn check(&self, device: &Device) -> Result<Risk> {
        let path = match self {
            Self::ContainerFile { action, .. } => return action.check(device),
            Self::DockerQuery { mode, query } => {
                query.check(*mode)?;
                return Ok(Risk::Query);
            }
            Self::Exec { command } => return classify(command),
            Self::List { path }
            | Self::Read { path }
            | Self::Mkdir { path }
            | Self::Write { path, .. } => path,
        };
        check_path(&device.root)?;
        check_path(path)?;
        ensure!(
            path == &device.root || path.starts_with(&(device.root.clone() + "/")),
            "路径超出设备授权目录"
        );
        match self {
            Self::List { .. } | Self::Read { .. } => Ok(Risk::Query),
            Self::Write {
                content, overwrite, ..
            } => {
                ensure!(
                    content.len() <= 65536 && !content.contains('\0'),
                    "仅支持 64 KiB 以内的文本"
                );
                ensure!(path != &device.root, "禁止覆盖根目录");
                Ok(if *overwrite {
                    Risk::Overwrite
                } else {
                    Risk::Change
                })
            }
            Self::Mkdir { .. } => {
                ensure!(path != &device.root, "请先在人工终端创建授权根目录");
                Ok(Risk::Change)
            }
            Self::ContainerFile { .. } | Self::Exec { .. } | Self::DockerQuery { .. } => {
                unreachable!()
            }
        }
    }
}
pub fn check_path(path: &str) -> Result<()> {
    ensure!(
        path.starts_with('/') && path.len() < 1024,
        "请设置绝对路径作为 MCP 文件根目录"
    );
    let mut parts = path[1..].split('/');
    ensure!(
        matches!(
            parts.next(),
            Some("home" | "srv" | "opt" | "tmp" | "var" | "data" | "mnt" | "root")
        ),
        "仅开放用户或应用数据目录"
    );
    let parts: Vec<_> = parts.collect();
    ensure!(
        !parts.is_empty()
            && parts.iter().all(|part| {
                !part.is_empty()
                    && !part.starts_with('.')
                    && !part.chars().any(char::is_control)
                    && !part.contains('\\')
                    && !matches!(
                        *part,
                        "authorized_keys"
                            | "id_rsa"
                            | "id_ed25519"
                            | "passwd"
                            | "shadow"
                            | "sudoers"
                    )
                    && !part.ends_with(".pem")
                    && !part.ends_with(".key")
            }),
        "授权目录需指定子目录，禁止隐藏路径、凭据及路径穿越"
    );
    ensure!(
        !path.starts_with("/var/")
            || path.starts_with("/var/log/")
            || path.starts_with("/var/www/"),
        "受保护的系统路径"
    );
    Ok(())
}

// Parse the whole command and rebuild it. No arbitrary CLI flags, shell syntax or follow mode.
pub(crate) fn container_name(name: &str) -> bool {
    name.len() <= 128
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}
fn log_period(value: &str) -> bool {
    let Some(num) = value.strip_suffix(['s', 'm', 'h']) else {
        return false;
    };
    !num.is_empty() && num.len() <= 6 && num.bytes().all(|b| b.is_ascii_digit())
}
pub fn docker_query(line: &str) -> Option<(&'static str, String)> {
    if line.len() > 512 {
        return None;
    }
    if let Some(name) = line.strip_prefix("docker stats --no-stream ") {
        return container_name(name).then(|| (STATS, line.to_owned()));
    }
    let args = line
        .strip_prefix("docker logs ")
        .or_else(|| line.strip_prefix("docker container logs "))?;
    let mut tokens = args.split(' ');
    let (mut tail, mut since, mut timestamps, mut container) = (None, None, false, None);
    while let Some(word) = tokens.next() {
        let (flag, value) = word
            .split_once('=')
            .map_or((word, None), |(k, v)| (k, Some(v)));
        match flag {
            "--tail" | "-n" if tail.is_none() => {
                let n = value.or_else(|| tokens.next())?;
                if !n.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                tail = Some(n.parse::<u16>().ok().filter(|v| (1..=1000).contains(v))?);
            }
            "--since" if since.is_none() => {
                since = Some(value.or_else(|| tokens.next()).filter(|v| log_period(v))?)
            }
            "--timestamps" | "-t" if value.is_none() && !timestamps => timestamps = true,
            _ if container.is_none() && container_name(word) => container = Some(word),
            _ => return None,
        }
    }
    let mut query = format!("docker logs --tail {}", tail.unwrap_or(200));
    if timestamps {
        query.push_str(" --timestamps")
    }
    if let Some(period) = since {
        query.push_str(&format!(" --since {period}"))
    }
    Some((LOGS, format!("{query} {}", container?)))
}

pub fn classify(command: &str) -> Result<Risk> {
    if READ.contains(&command) || docker_query(command).is_some() {
        return Ok(Risk::Query);
    }
    let Some((prefix, name)) = command.rsplit_once(' ') else {
        bail!("未列入内置命令模板")
    };
    ensure!(
        !name.is_empty()
            && name.len() <= 128
            && name.as_bytes()[0].is_ascii_alphanumeric()
            && name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.@-".contains(&c)),
        "不支持复合命令、脚本或特殊参数"
    );
    match prefix {
        "systemctl is-active" | "systemctl status" | "systemctl is-enabled" => Ok(Risk::Query),
        prefix if MANAGE.contains(&prefix) => Ok(Risk::Service),
        _ => bail!("命令或参数超出内置模板，已拦截"),
    }
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case", tag = "decision", content = "reason")]
pub enum Decision {
    Deny(String),
    Ask(String),
    Allow(String),
}
pub fn decide(dev: &Device, action: &Action) -> Decision {
    use Decision::*;
    if dev.access == Access::Off {
        return Deny("此设备未开放 MCP".into());
    }
    let risk = match action.check(dev) {
        Ok(risk) => risk,
        Err(err) => return Deny(err.to_string()),
    };
    if risk != Risk::Query && dev.access == Access::Read {
        return Deny("设备只读，已拦截变更".into());
    }
    if risk == Risk::Service && dev.access != Access::All {
        return Deny("服务管理需要设备「全部」权限".into());
    }
    if matches!(risk, Risk::Overwrite | Risk::Service) {
        return Ask("覆盖文件或变更服务必须逐次确认".into());
    }
    if dev.mode == Mode::Ask {
        return Ask("该设备要求逐次确认".into());
    }
    if risk == Risk::Query {
        let allowed = match action {
            Action::Exec { command } => {
                dev.allow.contains(command)
                    || docker_query(command)
                        .is_some_and(|(key, _)| dev.allow.iter().any(|v| v == key))
            }
            Action::DockerQuery { .. } => dev.allow.iter().any(|v| v == LOGS),
            _ => true,
        };
        if !allowed && !dev.allow.is_empty() && dev.mode != Mode::Full {
            return Ask("未在此设备的自动允许清单内".into());
        }
        return Allow("内置只读操作".into());
    }
    if dev.mode == Mode::Full {
        Allow("授权目录内新建".into())
    } else {
        Ask("写入需要确认".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn device() -> Device {
        Device {
            access: Access::All,
            mode: Mode::Full,
            root: "/srv/app".into(),
            ..Default::default()
        }
    }
    #[test]
    fn hard_limits_apply_in_full() {
        let mut dev = device();
        for cmd in [
            "sh",
            "sudo id",
            "pwd; whoami",
            "ls\nid",
            "ls /",
            "uname $(id)",
            "systemctl restart -a",
            "systemctl status app|id",
            "rm -rf /",
            "shutdown",
            "docker exec foo sh",
            "date -s now",
            "ls > a",
        ] {
            assert!(
                matches!(
                    decide(
                        &dev,
                        &Action::Exec {
                            command: cmd.into()
                        }
                    ),
                    Decision::Deny(_)
                ),
                "{cmd}"
            );
        }
        let restart = Action::Exec {
            command: "systemctl restart demo".into(),
        };
        assert!(matches!(decide(&dev, &restart), Decision::Ask(_)));
        dev.access = Access::Write;
        assert!(matches!(decide(&dev, &restart), Decision::Deny(_)));
        dev.access = Access::Read;
        assert!(matches!(
            decide(
                &dev,
                &Action::Mkdir {
                    path: "/srv/app/demo".into()
                }
            ),
            Decision::Deny(_)
        ));
        dev.mode = Mode::Ask;
        assert!(matches!(
            decide(
                &dev,
                &Action::Exec {
                    command: "uptime".into()
                }
            ),
            Decision::Ask(_)
        ));
    }
    #[test]
    fn docker_queries_respect_device_rules() {
        let mut dev = device();
        dev.access = Access::Read;
        let check = |d: &Device, c: &str| decide(d, &Action::Exec { command: c.into() });
        for cmd in [
            "docker logs api",
            "docker logs -n 5 api-1",
            "docker container logs --since=1h -t api_2",
            "docker stats --no-stream db",
            "docker images",
            "docker container ls -a",
        ] {
            assert!(matches!(check(&dev, cmd), Decision::Allow(_)), "{cmd}");
        }
        assert_eq!(
            docker_query("docker logs web --tail=70 --since 5m")
                .unwrap()
                .1,
            "docker logs --tail 70 --since 5m web"
        );
        assert_eq!(
            docker_query("docker logs app").unwrap().1,
            "docker logs --tail 200 app"
        );
        for cmd in [
            "docker logs",
            "docker logs -f foo",
            "docker logs --tail all app",
            "docker logs --tail 1001 foo",
            "docker logs --since 3h;id x",
            "docker logs --help",
            "docker logs foo | cat",
            "docker logs foo\nid",
            "docker logs foo bar",
            "docker logs $(id)",
            "docker logs --context other foo",
            "docker stats",
            "docker stop app",
            "docker exec app id",
            "docker inspect api",
            "docker logs -n 1 -n 2 web",
        ] {
            assert!(matches!(check(&dev, cmd), Decision::Deny(_)), "{cmd}");
        }
        dev.mode = Mode::Auto;
        dev.allow = vec!["pwd".into()];
        assert!(matches!(check(&dev, "docker logs api"), Decision::Ask(_)));
        dev.allow.push(LOGS.into());
        assert!(matches!(check(&dev, "docker logs api"), Decision::Allow(_)));
        dev.mode = Mode::Ask;
        assert!(matches!(check(&dev, "docker logs api"), Decision::Ask(_)));
        dev.access = Access::Off;
        assert!(matches!(check(&dev, "docker logs api"), Decision::Deny(_)));
    }
    #[test]
    fn file_boundaries() {
        for path in [
            "/srv/app2/x",
            "/srv/app/../x",
            "/srv/app/.ssh/config",
            "/srv/app/a.key",
            "/srv/app//x",
            "/etc/shadow",
        ] {
            assert!(matches!(
                decide(&device(), &Action::Read { path: path.into() }),
                Decision::Deny(_)
            ));
        }
        for overwrite in [false, true] {
            let write = Action::Write {
                path: "/srv/app/x".into(),
                content: "ok".into(),
                overwrite,
            };
            let result = decide(&device(), &write);
            assert!(if overwrite {
                matches!(result, Decision::Ask(_))
            } else {
                matches!(result, Decision::Allow(_))
            });
        }
    }
}

use anyhow::{Context, Result, ensure};
use std::{
    collections::{BTreeSet, HashMap},
    net::IpAddr,
};
use tern_sdk::{Value, json};
use time::{Date, Month, OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};

tern_sdk::plugin!(render);
fn timestamp(s: &str) -> Option<i64> {
    if let Ok(v) = s.parse::<i64>() {
        return Some(v);
    }
    if let Ok(v) = OffsetDateTime::parse(s, &Rfc3339) {
        return Some(v.unix_timestamp());
    }
    let (stamp, offset) = s.split_once('@')?;
    if !offset.is_ascii() || offset.len() != 5 || !matches!(offset.as_bytes()[0], b'+' | b'-') {
        return None;
    }
    let sign = if offset.starts_with('-') { -1 } else { 1 };
    let zone = UtcOffset::from_hms(
        offset[1..3].parse::<i8>().ok()?.checked_mul(sign)?,
        offset[3..].parse::<i8>().ok()?.checked_mul(sign)?,
        0,
    )
    .ok()?;
    let mut it = stamp.split(['/', ':']);
    let day = it.next()?.parse().ok()?;
    let mon = it.next()?;
    let index = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec"
        .split(' ')
        .position(|s| s == mon)?;
    let date = Date::from_calendar_date(
        it.next()?.parse().ok()?,
        Month::try_from((index + 1) as u8).ok()?,
        day,
    )
    .ok()?;
    let mut num = || it.next()?.parse().ok();
    Some(
        date.with_hms(num()?, num()?, num()?)
            .ok()?
            .assume_offset(zone)
            .unix_timestamp(),
    )
}
#[derive(Default)]
struct Summary {
    total: u32,
    failed: u32,
    success: u32,
    errors: u32,
    latest: i64,
    peers: HashMap<IpAddr, Vec<(i64, bool)>>,
}
impl Summary {
    fn event(&mut self, at: i64, ip: IpAddr, kind: &str) {
        self.total += 1;
        self.latest = self.latest.max(at);
        match kind {
            "fail" => {
                self.failed += 1;
                self.peers.entry(ip).or_default().push((at, false))
            }
            "ok" => {
                self.success += 1;
                self.peers.entry(ip).or_default().push((at, true))
            }
            n => {
                if n.starts_with(['4', '5']) {
                    self.errors += 1;
                    self.peers.entry(ip).or_default().push((at, false))
                }
            }
        }
    }
    fn alerts(&mut self, web: bool) -> Vec<Value> {
        let mut alerts = vec![];
        for (ip, events) in &mut self.peers {
            events.sort_by_key(|v| v.0);
            let (mut start, mut count, mut peak, mut at, mut follow) = (0, 0u32, 0, 0, None);
            for &(t, ok) in events.iter() {
                while t - events[start].0 > 300 {
                    if !events[start].1 {
                        count -= 1
                    }
                    start += 1
                }
                if ok {
                    if count >= 5 {
                        follow = Some(t)
                    }
                } else {
                    count += 1;
                    if count >= peak {
                        peak = count;
                        at = t
                    }
                }
            }
            if follow.is_some() || peak >= if web { 30 } else { 10 } {
                alerts.push(json!({"ip":ip.to_string(),"peak":peak,"after":follow.is_some(),"at":follow.unwrap_or(at)}));
            }
        }
        alerts.sort_by_key(|v| {
            std::cmp::Reverse((v["after"] == true, v["at"].as_i64(), v["peak"].as_u64()))
        });
        alerts.truncate(6);
        alerts
    }
    fn report(&mut self, web: bool, available: bool) -> Value {
        let mut recent = Vec::new();
        if !web {
            for (ip, events) in &self.peers {
                let mut successes = events.iter().filter(|(_, ok)| *ok).map(|(at, _)| *at);
                if let Some(latest) = successes.clone().max() {
                    recent.push((latest, *ip, successes.by_ref().count()));
                }
            }
            recent.sort_unstable_by(|a, b| b.cmp(a));
            recent.truncate(12);
        }
        json!({"recent":recent,"available":available,"total":self.total,"failed":self.failed,"success":self.success,
        "errors":self.errors,"latest":self.latest,"alerts":self.alerts(web)})
    }
}

fn analyze(raw: &str, local: bool, hours: u32) -> Result<Value> {
    let now = raw
        .lines()
        .find_map(|s| s.strip_prefix("TERN_NOW ")?.parse::<i64>().ok())
        .context("未获得设备时间")?;
    ensure!(
        (1..=4_102_444_800).contains(&now) && raw.lines().any(|s| s == "TERN_END"),
        "采样未完成"
    );
    let mut sources = BTreeSet::new();
    let mut limits = BTreeSet::new();
    let mut ssh = Summary::default();
    let mut file = Summary::default();
    let mut win = Summary::default();
    let mut web = std::collections::BTreeMap::<&str, Summary>::new();
    let mut service = None;
    let mut threats = 0;
    let mut threat_at = 0;
    for line in raw.lines() {
        let parts: Vec<_> = line.split_ascii_whitespace().take(6).collect();
        match parts.as_slice() {
            ["SERVICE", value] => service = Some(*value),
            ["SOURCE", name] => {
                sources.insert(*name);
                if name.starts_with("W3SVC") || name.contains("access") {
                    web.entry(name).or_default();
                }
            }
            ["LIMIT", name] => {
                limits.insert(*name);
            }
            ["THREAT", stamp] => {
                if let Some(t) = timestamp(stamp)
                    && t >= now - i64::from(hours) * 3600
                    && t <= now
                {
                    threat_at = threat_at.max(t);
                    threats += 1
                }
            }
            [
                kind @ ("AUTH" | "FILEAUTH" | "WIN" | "WEB"),
                stamp,
                ip,
                result,
                rest @ ..,
            ] => {
                let (Some(t), Ok(addr)) = (timestamp(stamp), ip.parse::<IpAddr>()) else {
                    limits.insert("格式不支持");
                    continue;
                };
                if t < now - i64::from(hours) * 3600 || t > now {
                    continue;
                }
                match *kind {
                    "AUTH" => ssh.event(t, addr, result),
                    "FILEAUTH" => file.event(t, addr, result),
                    "WIN" => win.event(t, addr, result),
                    "WEB" => {
                        if let Some(name) = rest.first()
                            && sources.contains(name)
                        {
                            web.entry(name).or_default().event(t, addr, result)
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    // Pick one authentication stream to avoid counting journal/syslog duplicates.
    if file.total > ssh.total {
        ssh = file
    }
    let available = sources.iter().any(|s| {
        matches!(
            *s,
            "journal" | "OpenSSH" | "/var/log/auth.log" | "/var/log/secure"
        )
    });
    let sites: Vec<_> = web
        .into_iter()
        .map(|(name, mut stats)| json!({"name":name,"stats":stats.report(true,true)}))
        .collect();
    Ok(
        json!({"local":local,"at":now,"hours":hours,"sources":sources,"limits":limits,
        "ssh":ssh.report(false,available),"windows":win.report(false,sources.contains("Windows")),
        "service":service,"threatAt":threat_at,"defender":sources.contains("Defender"),"threats":threats,"web":sites}),
    )
}

fn render(input: &Value) -> Value {
    let Ok(r) = analyze(
        input["events"].as_str().unwrap_or_default(),
        input["local"] == true,
        input["hours"].as_u64().unwrap_or(1) as u32,
    ) else {
        return json!({"error":"日志采样未完成，无法分析"});
    };
    let mut rows = vec![];
    let mut notes = Vec::<String>::new();
    let mut alerts = vec![];
    let mut details = vec![];
    let mut covered = false;
    let mut missing = false;
    let local = r["local"] == true;
    let mut sources = vec![("SSH", &r["ssh"], false)];
    if local {
        sources.push(("Windows 网络登录", &r["windows"], false));
    }
    for site in r["web"].as_array().unwrap() {
        sources.push((site["name"].as_str().unwrap(), &site["stats"], true))
    }
    for (label, stat, web) in sources {
        let text = if stat["available"] != true {
            missing = true;
            "未读取".to_owned()
        } else if web {
            format!("{} 条 · {} 异常", stat["total"], stat["errors"])
        } else {
            format!("失败 {} · 成功 {}", stat["failed"], stat["success"])
        };
        covered |= stat["total"] != 0;
        rows.push(json!([label, text]));
        for a in stat["alerts"].as_array().unwrap() {
            let after = a["after"] == true;
            let title = if web {
                "Web 错误响应集中"
            } else if after {
                "多次失败后登录成功"
            } else {
                "疑似登录爆破"
            };
            let ip = a["ip"].as_str().unwrap();
            alerts.push(json!({"title":title,"at":a["at"],"source":label,"ip":ip,"priority":if after{2}else{1},"detail":format!("{} · 5 分钟峰值 {} 次{}",ip,a["peak"],if web{"错误"}else{"失败"})}));
        }
        if let Some(list) = stat["recent"].as_array().filter(|l| !l.is_empty()) {
            let values: Vec<_> = list
                .iter()
                .map(|item| {
                    json!([
                        format!("{} · {} 次", item[1].as_str().unwrap(), item[2]),
                        item[0]
                    ])
                })
                .collect();
            details.push(json!({"title":format!("{label} · 最近成功登录来源"),"rows":values,"text":"含工具连接，每个地址显示最近登录时间，最多 12 个地址。"}));
        }
    }
    if r["web"].as_array().unwrap().is_empty() {
        missing = true;
        rows.push(json!([
            if local {
                "Web · IIS"
            } else {
                "Web · Nginx / Apache"
            },
            "未读取"
        ]));
    }
    if local {
        let count = r["threats"].as_u64().unwrap();
        if count > 0 {
            alerts.push(json!({"title":"Defender 检测记录","source":"Defender","at":r["threatAt"],"detail":format!("{count} 条检测事件，请核实处置结果"),"priority":2}))
        }
        rows.push(json!([
            "Defender 事件",
            if r["defender"] == true {
                format!("{count} 条检测")
            } else {
                missing = true;
                "未读取".to_owned()
            }
        ]));
        notes.push(
            match r["service"].as_str() {
                Some("Stopped") => "Defender 服务已停止",
                Some("Running") => "Defender 服务运行中",
                _ => "Defender 服务状态未知",
            }
            .to_owned()
                + "，历史事件不代表当前防护状态。",
        );
    }
    if missing {
        notes.push("未读取项目无法判断，请检查权限、日志路径及审计配置。".into());
    }
    if !r["limits"].as_array().unwrap().is_empty() {
        notes.push(format!(
            "采样受限 · {}",
            r["limits"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("、")
        ));
    }
    notes.push("未触发规则也无法排除入侵，发现异常请核对原始日志。".into());
    details.push(json!({"title":"检查范围与判断依据","text":"同一来源 5 分钟登录失败 10 次，或至少 5 次失败后成功登录。Web 每个日志文件同一来源 5 分钟内出现 30 次 4xx 或 5xx 时提醒。共享出口、代理和服务故障可能误报。每类最多显示 6 个来源。","rows":[]}));
    alerts.sort_by_key(|a| std::cmp::Reverse((a["priority"].as_u64(), a["at"].as_i64())));
    let headline = if !alerts.is_empty() {
        format!("需核实的信号 · {}", alerts.len())
    } else if covered {
        "已读样本未触发规则".to_owned()
    } else {
        "未获取到相关事件".to_owned()
    };
    json!({"headline":headline,"at":r["at"],"notes":notes,"rows":rows,"details":details,"alerts":alerts,"coverage":r["sources"]})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_auth_bursts_without_counting_duplicate_logs() -> Result<()> {
        let mut log = "TERN_NOW 1760000060\nSOURCE journal\nSOURCE /var/log/auth.log\n".to_string();
        for i in 0..10 {
            for src in ["AUTH", "FILEAUTH"] {
                log.push_str(&format!("{src} {} 192.0.2.7 fail\n", 1760000000 + i))
            }
        }
        log.push_str("AUTH 1760000050 192.0.2.7 ok\nAUTH 1759990000 192.0.2.7 fail\nTERN_END");
        let report = analyze(&log, false, 1)?;
        assert_eq!(report["ssh"]["failed"], 10);
        assert_eq!(
            report["ssh"]["recent"],
            json!([[1760000050, "192.0.2.7", 1]])
        );
        assert_eq!(report["ssh"]["alerts"][0]["after"], true);
        assert_eq!(report["windows"]["available"], false);
        assert_eq!(report["web"].as_array().unwrap().len(), 0);
        Ok(())
    }
    #[test]
    fn parses_status_by_site_and_preserves_unknown_coverage() -> Result<()> {
        let t = timestamp("2026-01-01T02:00:00Z").unwrap();
        assert_eq!(timestamp("01/Jan/2026:10:00:00@+0800"), Some(t));
        let mut log = format!("TERN_NOW {t}\nSOURCE W3SVC1\nSOURCE W3SVC2\n");
        log.push_str(&"WEB 2026-01-01T02:00:00Z 192.0.2.1 403 W3SVC1\n".repeat(31));
        log.push_str("WEB 2026-01-01T02:00:00Z 192.0.2.1 200 W3SVC2\nTERN_END");
        let value = analyze(&log, true, 24)?;
        assert_eq!(value["web"][0]["stats"]["alerts"][0]["peak"], 31);
        assert_eq!(value["web"][1]["stats"]["errors"], 0);
        assert_eq!(value["ssh"]["available"], false);
        Ok(())
    }
    #[test]
    fn avoid_cross_window_and_cross_source_alerts() -> Result<()> {
        let mut log =
            "TERN_NOW 1760001000\nSOURCE Windows\nSOURCE Defender\nTHREAT 1760000800\n".to_owned();
        for ip in ["192.0.2.1", "192.0.2.2"] {
            log.push_str(&format!("WIN 1760000000 {ip} fail\n").repeat(5));
            log.push_str(&format!("WIN 1760000301 {ip} ok\n"));
        }
        log.push_str("TERN_END");
        let r = analyze(&log, true, 1)?;
        assert_eq!(r["windows"]["alerts"], json!([]));
        assert_eq!(r["threats"], 1);
        assert!(analyze("TERN_NOW 1760000000", true, 1).is_err());
        Ok(())
    }
}

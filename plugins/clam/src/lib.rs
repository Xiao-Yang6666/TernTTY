use tern_sdk::{Value, json};
tern_sdk::plugin!(render);
fn render(input: &Value) -> Value {
    if input["op"] == "probe" {
        let version = input["out"]
            .as_str()
            .unwrap_or_default()
            .lines()
            .find_map(|s| s.strip_prefix("ClamAV "))
            .and_then(|s| s.split_whitespace().next());
        if let Some(ver) = version.filter(|_| input["code"] == 0) {
            return json!({"headline":"引擎可用","rows":[["ClamAV",ver]],"ready":true,"notes":["选择远端文件或目录并确认后开始。最多 3 分钟，不自动隔离、删除或下载。"]});
        }
        return json!({"headline":"未检测到可用的 ClamAV","notes":["安装后重新检查引擎。应用不会自动安装或提权。"],"details":[{"title":"手动安装引导","text":"Debian / Ubuntu 示例，请先核实系统、软件源和权限，再自行决定是否执行。\n\nsudo apt update\nsudo apt install clamav\n\n确认病毒库已更新。仅在没有更新服务运行时手动执行 sudo freshclam。使用 clamscan --version 验证。其他发行版请参阅 ClamAV 官方文档。","rows":[]}]});
    }
    let result = scan_result(
        input["out"].as_str().unwrap_or_default(),
        input["err"].as_str().unwrap_or_default(),
        input["code"].as_i64().unwrap_or(-1) as i32,
    );
    let mut alerts = vec![];
    let headline = match result["status"].as_str() {
        Some("detected") => {
            alerts.push(json!({"title":"发现可疑文件","source":"ClamAV","detail":"请核实扫描结果，不要直接删除。","priority":2,"at":input["at"]}));
            "发现可疑文件"
        }
        Some("none") => "本次未报告命中",
        _ => "扫描未完成",
    };
    let mut notes = vec![result["note"].clone(), result["detail"].clone()];
    notes.extend(result["hits"].as_array().unwrap().iter().cloned());
    json!({"headline":headline,"rows":[["已扫描文件",result["count"].to_string()]],"ready":true,"notes":notes,"alerts":alerts})
}
fn scan_result(out: &str, err: &str, status: i32) -> Value {
    let count = out
        .lines()
        .find_map(|l| l.strip_prefix("Scanned files:")?.trim().parse::<u64>().ok())
        .unwrap_or_default();
    let hits: Vec<_> = out
        .lines()
        .filter(|l| l.ends_with(" FOUND"))
        .take(30)
        .map(|s| s.chars().take(300).collect::<String>())
        .collect();
    let incomplete = !(status == 0 || (status == 1 && !hits.is_empty()))
        || count == 0
        || !err.trim().is_empty()
        || out.contains("ERROR")
        || out.contains("WARNING")
        || out
            .lines()
            .any(|line| line.starts_with("Total errors:") && !line.ends_with(": 0"));
    let result = if (status == 1 && out.lines().any(|line| line.starts_with("Infected files:")))
        || !hits.is_empty()
    {
        "detected"
    } else if incomplete {
        "incomplete"
    } else {
        "none"
    };
    let note = match status {
        3 => "不扫描符号链接",
        124 => "达到三分钟上限",
        127 => "请确认已安装 clamscan 及 timeout",
        255 => "SSH 已断开，远端结果未知",
        _ if incomplete => "可能存在未扫描文件，请检查病毒库、权限和引擎提示",
        _ => "仅代表本次扫描范围，受引擎大小及格式限制",
    };
    json!({"status":result,"count":count,"hits":hits,"note":note,"detail":err.chars().take(400).collect::<String>()})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn results() {
        assert_eq!(scan_result("Scanned files: 3", "", 0)["status"], "none");
        assert_eq!(scan_result("", "", 0)["status"], "incomplete");
        assert_eq!(scan_result("", "", 124)["status"], "incomplete");
        assert_eq!(scan_result("", "", 1)["status"], "incomplete");
        assert_eq!(scan_result("file: test FOUND", "", 1)["status"], "detected");
    }

    #[test]
    fn probe() {
        assert_eq!(
            render(&json!({"op":"probe","out":"ClamAV 1.4","code":0}))["ready"],
            true
        );
        assert_ne!(
            render(&json!({"op":"probe","out":"","code":127}))["ready"],
            true
        );
    }
}

use tern_sdk::{Value, json};
tern_sdk::plugin!(overview);

fn overview(input: &Value) -> Value {
    let Some(list) = input["containers"].as_array() else {
        return json!({"error":"无法读取容器列表"});
    };
    let running = list.iter().filter(|c| c["state"] == "running").count();
    let unhealthy = list
        .iter()
        .filter(|c| {
            c["status"]
                .as_str()
                .is_some_and(|s| s.contains("(unhealthy)"))
        })
        .count();
    let stopped = list.iter().filter(|c| c["state"] == "exited").count();
    json!({"headline": format!("{} 个容器 · {} 个运行中",list.len(),running),
           "rows":[["已退出",stopped],["健康检查异常",unhealthy]]})
}

#[test]
fn summary() {
    let view = overview(
        &json!({"containers":[{"state":"running","status":"Up (unhealthy)"},{"state":"exited"}]}),
    );
    assert_eq!(view["headline"], "2 个容器 · 1 个运行中");
    assert_eq!(view["rows"][1][1], 1);
    assert_eq!(view["rows"][0][1], 1);
}

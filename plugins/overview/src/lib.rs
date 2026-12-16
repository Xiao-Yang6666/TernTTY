use tern_sdk::{Value, json};
tern_sdk::plugin!(render);

fn render(input: &Value) -> Value {
    let total = input["total"].as_u64().unwrap_or_default();
    let online = input["online"].as_u64().unwrap_or_default();
    let percent = (100 * online).checked_div(total).unwrap_or_default();
    json!({"headline":format!("{online} 个在线会话"),"rows":[["全部终端",total.to_string()],["在线比例",format!("{percent}%")]],"notes":["统计范围仅包含当前窗口，不包含终端内容。"]})
}

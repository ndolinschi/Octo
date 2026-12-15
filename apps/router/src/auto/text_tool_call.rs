use serde_json::Value;

pub fn looks_like_text_tool_call(text: &str, tools: &[&str]) -> bool {
    if tools.is_empty() || text.trim().is_empty() {
        return false;
    }
    if text_has_tool_call_tags(text, tools) {
        return true;
    }
    json_names_match_tools(text, tools)
}

pub fn assistant_text_tool_call(body: &Value) -> bool {
    let tools = tool_names(body);
    if tools.is_empty() {
        return false;
    }
    let tool_refs: Vec<&str> = tools.iter().map(String::as_str).collect();
    for message in recent_assistant_messages(body) {
        let text = content_text(message.get("content"));
        if looks_like_text_tool_call(&text, &tool_refs) {
            return true;
        }
    }
    false
}

pub fn response_has_text_tool_call(response: &str, tools: &[String]) -> bool {
    if tools.is_empty() {
        return false;
    }
    let tool_refs: Vec<&str> = tools.iter().map(String::as_str).collect();
    let combined = collect_response_text(response);
    looks_like_text_tool_call(&combined, &tool_refs)
}

fn find_ascii_case_insensitive(haystack: &str, needle_lower: &[u8]) -> Option<usize> {
    haystack
        .as_bytes()
        .windows(needle_lower.len())
        .position(|window| window.eq_ignore_ascii_case(needle_lower))
}

fn text_has_tool_call_tags(text: &str, tools: &[&str]) -> bool {
    let Some(start) = find_ascii_case_insensitive(text, b"<tool_call") else {
        return false;
    };
    let rest = &text[start..];
    let Some(end_rel) = find_ascii_case_insensitive(rest, b"</tool_call>") else {
        return json_names_match_tools(rest, tools);
    };
    json_names_match_tools(&rest[..end_rel], tools)
}

fn json_names_match_tools(text: &str, tools: &[&str]) -> bool {
    for candidate in json_candidates(text) {
        if let Ok(value) = serde_json::from_str::<Value>(candidate) {
            if value_names_match_tools(&value, tools) {
                return true;
            }
        }
    }
    false
}

fn value_names_match_tools(value: &Value, tools: &[&str]) -> bool {
    match value {
        Value::Array(items) => items
            .iter()
            .any(|item| value_names_match_tools(item, tools)),
        Value::Object(map) => {
            object_is_tool_call(value, tools)
                || map
                    .values()
                    .any(|child| value_names_match_tools(child, tools))
        }
        _ => false,
    }
}

fn object_is_tool_call(value: &Value, tools: &[&str]) -> bool {
    let Some(name) = value.get("name").and_then(Value::as_str) else {
        return false;
    };
    if !tools.contains(&name) {
        return false;
    }
    value.get("arguments").is_some() || value.get("input").is_some()
}

fn json_candidates(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut stack: Vec<(u8, usize)> = Vec::new();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut in_string = false;
    let mut escape = false;

    for (i, &c) in bytes.iter().enumerate() {
        if in_string {
            if escape {
                escape = false;
            } else if c == b'\\' {
                escape = true;
            } else if c == b'"' || c == b'\n' || c == b'\r' {
                in_string = false;
            }
            continue;
        }
        match c {
            b'"' if !stack.is_empty() => in_string = true,
            b'{' | b'[' => stack.push((c, i)),
            b'}' | b']' => {
                let expected = if c == b'}' { b'{' } else { b'[' };
                if let Some(&(open, start)) = stack.last() {
                    if open == expected {
                        stack.pop();
                        while spans.last().is_some_and(|&(s, _)| s >= start) {
                            spans.pop();
                        }
                        spans.push((start, i));
                    }
                }
            }
            _ => {}
        }
    }

    spans
        .into_iter()
        .map(|(start, end)| &text[start..=end])
        .collect()
}

fn collect_response_text(response: &str) -> String {
    if response.trim_start().starts_with('{') {
        if let Ok(value) = serde_json::from_str::<Value>(response) {
            return content_text(value.get("content"));
        }
    }
    let mut text = String::new();
    let mut saw_sse = false;
    for line in response.lines() {
        let Some(data) = line.strip_prefix("data:").map(str::trim_start) else {
            continue;
        };
        saw_sse = true;
        if !(data.contains("\"content_block_delta\"") || data.contains("\"content_block_start\""))
            || !data.contains("\"text\"")
        {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        if event.get("type").and_then(Value::as_str) == Some("content_block_delta") {
            if let Some(piece) = event
                .get("delta")
                .and_then(|delta| delta.get("text"))
                .and_then(Value::as_str)
            {
                text.push_str(piece);
            }
        } else if event.get("type").and_then(Value::as_str) == Some("content_block_start") {
            if let Some(piece) = event
                .get("content_block")
                .and_then(|block| block.get("text"))
                .and_then(Value::as_str)
            {
                text.push_str(piece);
            }
        }
    }
    if !text.is_empty() || saw_sse {
        text
    } else {
        response.to_string()
    }
}

fn tool_names(body: &Value) -> Vec<String> {
    body.get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| {
                    tool.get("name")
                        .and_then(Value::as_str)
                        .or_else(|| {
                            tool.get("function")
                                .and_then(|function| function.get("name"))
                                .and_then(Value::as_str)
                        })
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn recent_assistant_messages(body: &Value) -> Vec<&Value> {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for message in messages.iter().rev() {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        out.push(message);
        if out.len() == 2 {
            break;
        }
    }
    out
}

fn content_text(content: Option<&Value>) -> String {
    let Some(content) = content else {
        return String::new();
    };
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(parts) = content.as_array() else {
        return String::new();
    };
    let mut text = String::new();
    for part in parts {
        if let Some(piece) = part.get("text").and_then(Value::as_str) {
            text.push_str(piece);
        } else if let Some(piece) = part.as_str() {
            text.push_str(piece);
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_candidates_handles_unclosed_and_nested_braces_in_linear_time() {
        let unclosed = "{".repeat(20_000);
        assert!(json_candidates(&unclosed).is_empty());

        let nested = format!("{}{}", "{".repeat(10_000), "}".repeat(10_000));
        let found = json_candidates(&nested);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].len(), 20_000);
    }

    #[test]
    fn detector_finds_tool_call_after_unclosed_brace_and_inside_wrapper() {
        let tools = ["Bash", "Read"];
        let after_unclosed = format!(
            "{} {{\"name\":\"Bash\",\"arguments\":{{\"command\":\"ls\"}}}}",
            "{ ".repeat(500)
        );
        assert!(looks_like_text_tool_call(&after_unclosed, &tools));

        let wrapped = r#"{"tool_calls":[{"name":"Read","input":{"file_path":"/tmp/x"}}]}"#;
        assert!(looks_like_text_tool_call(wrapped, &tools));

        let upper_tag = "<TOOL_CALL>{\"name\":\"Read\",\"arguments\":{}}</TOOL_CALL>";
        assert!(looks_like_text_tool_call(upper_tag, &tools));
    }

    #[test]
    fn collect_response_text_returns_empty_for_tool_only_sse() {
        let sse = concat!(
            "event: message_start\n",
            "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\"}}\n\n",
            "event: content_block_start\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"Bash\",\"input\":{}}}\n\n",
            "event: content_block_delta\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"command\\\":\\\"ls\\\"}\"}}\n\n",
            "event: message_stop\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        );
        assert_eq!(collect_response_text(sse), "");
        assert!(!response_has_text_tool_call(
            sse,
            &["Bash".to_string(), "Read".to_string()]
        ));
    }
}

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::providers::llm::is_subagent;
use crate::providers::openrouter::OpenRouterModels;

use super::catalog::{self, ids_match, RequireParameters};

pub fn session_id(body: &Value) -> Option<String> {
    let raw = body.get("metadata")?.get("user_id")?;
    let text = raw.as_str()?;
    let parsed: Value = serde_json::from_str(text).ok()?;
    parsed
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::to_string)
}

pub fn session_key(body: &Value) -> Option<String> {
    let id = session_id(body)?;
    if is_subagent(body) {
        let hash = subagent_task_hash(body);
        Some(format!("{id}#sub:{hash}"))
    } else {
        Some(id)
    }
}

pub fn is_subagent_key(session_key: &str) -> bool {
    session_key.contains("#sub:")
}

pub fn parent_session_id(session_key: &str) -> Option<&str> {
    session_key
        .split_once("#sub:")
        .map(|(parent, _)| parent)
        .filter(|parent| !parent.is_empty())
}

pub fn subagent_task_hash(body: &Value) -> String {
    let digest = Sha256::digest(first_user_text(body).as_bytes());
    hex::encode(&digest[..6])
}

pub fn first_user_text(body: &Value) -> String {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return String::new();
    };
    for message in messages {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        return content_text(message.get("content"));
    }
    String::new()
}

pub fn is_housekeeping(text: &str) -> bool {
    text.contains("Write the title in the predominant language")
        || text.contains("Describe your most recent action")
        || text.contains("[SYSTEM NOTIFICATION - NOT USER INPUT]")
        || text.contains("Current state: working")
        || text.contains("[SUGGESTION MODE:")
        || text.contains("The user stepped away and is coming back")
        || text.contains("Recap in under 40 words")
        || text.contains("2-4 word lowercase label for this job")
}

pub fn is_permission_check(text: &str) -> bool {
    text.contains("Err on the side of blocking") || text.trim_start().starts_with("<transcript>")
}

pub fn last_user_text(body: &Value) -> String {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return String::new();
    };
    for message in messages.iter().rev() {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        return content_text(message.get("content"));
    }
    String::new()
}

pub fn question_text(body: &Value) -> String {
    strip_question_noise(&last_user_text(body))
}

const DECISION_TEXT_MAX_CHARS: usize = 2000;

pub fn cap_decision_text(text: &str) -> String {
    if text.chars().count() <= DECISION_TEXT_MAX_CHARS {
        return text.to_string();
    }
    text.chars().take(DECISION_TEXT_MAX_CHARS).collect()
}

pub fn cap_classifier_text(text: &str) -> String {
    let total = text.chars().count();
    if total <= DECISION_TEXT_MAX_CHARS {
        return text.to_string();
    }
    let widest_marker = format!("\n[... {total} chars omitted ...]\n");
    let budget = DECISION_TEXT_MAX_CHARS.saturating_sub(widest_marker.chars().count());
    let head_len = budget / 2;
    let tail_len = budget - head_len;
    let omitted = total - head_len - tail_len;
    let head: String = text.chars().take(head_len).collect();
    let tail: String = text.chars().skip(total - tail_len).collect();
    format!("{head}\n[... {omitted} chars omitted ...]\n{tail}")
}

pub(crate) fn strip_question_noise(text: &str) -> String {
    let without_blocks = remove_tagged_blocks(text);
    strip_wrapper_tags(&without_blocks).trim().to_string()
}

fn is_wrapper_tag(name: &str) -> bool {
    name.eq_ignore_ascii_case("session")
        || name.eq_ignore_ascii_case("conversation")
        || name.eq_ignore_ascii_case("command-args")
}

struct NextGt<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: Option<usize>,
    trimmed_end_cache: Option<(usize, usize)>,
}

impl<'a> NextGt<'a> {
    fn new(text: &'a str) -> Self {
        let bytes = text.as_bytes();
        let pos = bytes.iter().position(|&b| b == b'>');
        Self {
            text,
            bytes,
            pos,
            trimmed_end_cache: None,
        }
    }

    fn at_or_after(&mut self, from: usize) -> Option<usize> {
        let cur = self.pos?;
        if cur >= from {
            return Some(cur);
        }
        self.pos = self.bytes[from..]
            .iter()
            .position(|&b| b == b'>')
            .map(|rel| from + rel);
        self.trimmed_end_cache = None;
        self.pos
    }

    fn is_self_closing(&mut self, after_name_start: usize, gt_pos: usize) -> bool {
        let trimmed_end = match self.trimmed_end_cache {
            Some((cached_gt, end)) if cached_gt == gt_pos => end,
            _ => {
                let end = self.text[..gt_pos].trim_end().len();
                self.trimmed_end_cache = Some((gt_pos, end));
                end
            }
        };
        trimmed_end > after_name_start && self.bytes[trimmed_end - 1] == b'/'
    }
}

struct ClosingTagIndex<'a> {
    exact: std::collections::HashMap<&'a str, Vec<usize>>,
    lower: std::collections::HashMap<String, Vec<usize>>,
}

impl<'a> ClosingTagIndex<'a> {
    fn build(text: &'a str) -> Self {
        let mut exact: std::collections::HashMap<&'a str, Vec<usize>> =
            std::collections::HashMap::new();
        let mut lower: std::collections::HashMap<String, Vec<usize>> =
            std::collections::HashMap::new();
        let bytes = text.as_bytes();
        let mut i = 0;
        while i + 3 < bytes.len() {
            if bytes[i] == b'<' && bytes[i + 1] == b'/' {
                let name_start = i + 2;
                let mut j = name_start;
                while j < bytes.len()
                    && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'-' || bytes[j] == b'_')
                {
                    j += 1;
                }
                if j > name_start && j < bytes.len() && bytes[j] == b'>' {
                    let name = &text[name_start..j];
                    exact.entry(name).or_default().push(i);
                    lower.entry(name.to_ascii_lowercase()).or_default().push(i);
                    i = j + 1;
                    continue;
                }
            }
            i += 1;
        }
        Self { exact, lower }
    }

    fn find(&self, from: usize, tag_name: &str) -> Option<usize> {
        if self.lower.is_empty() {
            return None;
        }
        if let Some(positions) = self.exact.get(tag_name) {
            let idx = positions.partition_point(|&pos| pos < from);
            if let Some(&pos) = positions.get(idx) {
                return Some(pos);
            }
        }
        let positions = if tag_name.bytes().any(|b| b.is_ascii_uppercase()) {
            let lowered = tag_name.to_ascii_lowercase();
            self.lower.get(&lowered)
        } else {
            self.lower.get(tag_name)
        }?;
        let idx = positions.partition_point(|&pos| pos < from);
        positions.get(idx).copied()
    }
}

fn remove_tagged_blocks(text: &str) -> String {
    let bytes = text.as_bytes();
    if !bytes.contains(&b'<') {
        return text.to_string();
    }
    let closing_tags = ClosingTagIndex::build(text);
    let mut next_gt = NextGt::new(text);
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            let start = i;
            while i < bytes.len() && bytes[i] != b'<' {
                i += 1;
            }
            out.push_str(&text[start..i]);
            continue;
        }
        let Some((tag_name, tag_len, self_closing)) = parse_open_tag_at(text, i, &mut next_gt)
        else {
            out.push('<');
            i += 1;
            continue;
        };
        if is_wrapper_tag(tag_name) {
            out.push_str(&text[i..i + tag_len]);
            i += tag_len;
            continue;
        }
        if self_closing {
            i += tag_len;
            continue;
        }
        let search_from = i + tag_len;
        if let Some(close_pos) = closing_tags.find(search_from, tag_name) {
            i = close_pos + tag_name.len() + 3;
            continue;
        }
        out.push('<');
        i += 1;
    }
    out
}

fn parse_open_tag_at<'a>(
    text: &'a str,
    start: usize,
    next_gt: &mut NextGt<'a>,
) -> Option<(&'a str, usize, bool)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'<') || bytes.get(start + 1) == Some(&b'/') {
        return None;
    }
    let name_start = start + 1;
    let mut name_end = name_start;
    while name_end < bytes.len()
        && (bytes[name_end].is_ascii_alphanumeric()
            || bytes[name_end] == b'-'
            || bytes[name_end] == b'_')
    {
        name_end += 1;
    }
    if name_end == name_start {
        return None;
    }
    let next_char = text[name_end..].chars().next()?;
    if !(next_char.is_whitespace() || next_char == '>' || next_char == '/') {
        return None;
    }
    let gt_pos = next_gt.at_or_after(name_end)?;
    let self_closing = next_gt.is_self_closing(name_end, gt_pos);
    Some((
        &text[name_start..name_end],
        gt_pos - start + 1,
        self_closing,
    ))
}

fn strip_wrapper_tags(text: &str) -> String {
    let bytes = text.as_bytes();
    if !bytes.contains(&b'<') {
        return text.to_string();
    }
    let mut next_gt = NextGt::new(text);
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel) = bytes[i..].iter().position(|&b| b == b'<') else {
            out.push_str(&text[i..]);
            break;
        };
        out.push_str(&text[i..i + rel]);
        i += rel;
        if let Some((name, len, _)) = parse_open_tag_at(text, i, &mut next_gt) {
            if is_wrapper_tag(name) {
                i += len;
                continue;
            }
        }
        if let Some((name, len)) = closing_tag_name_at(text, i, &mut next_gt) {
            if is_wrapper_tag(name) {
                i += len;
                continue;
            }
        }
        out.push('<');
        i += 1;
    }
    out
}

fn closing_tag_name_at<'a>(
    text: &'a str,
    start: usize,
    next_gt: &mut NextGt<'a>,
) -> Option<(&'a str, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'<') || bytes.get(start + 1) != Some(&b'/') {
        return None;
    }
    let gt_pos = next_gt.at_or_after(start + 2)?;
    let name = text[start + 2..gt_pos].trim();
    if name.is_empty() {
        return None;
    }
    Some((name, gt_pos - start + 1))
}

pub fn last_user_tool_results_only(body: &Value) -> bool {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return false;
    };
    for message in messages.iter().rev() {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        return message_tool_results_only(message);
    }
    false
}

fn message_tool_results_only(message: &Value) -> bool {
    let Some(parts) = message.get("content").and_then(Value::as_array) else {
        return false;
    };
    if parts.is_empty() {
        return false;
    }
    parts
        .iter()
        .all(|part| part.get("type").and_then(Value::as_str) == Some("tool_result"))
}

fn is_valid_trim_start(message: &Value) -> bool {
    message.get("role").and_then(Value::as_str) == Some("user")
        && !message_tool_results_only(message)
}

#[derive(Debug, Clone, PartialEq)]
pub struct HousekeepingTrim {
    pub body: Value,
    pub shortened: bool,
    pub trimmed_from_tokens: Option<u64>,
}

pub fn trim_housekeeping(body: &Value, keep_messages: u32, pre_tokens: u64) -> HousekeepingTrim {
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return HousekeepingTrim {
            body: body.clone(),
            shortened: false,
            trimmed_from_tokens: None,
        };
    };
    let keep = keep_messages.max(1) as usize;
    if messages.len() <= keep {
        return HousekeepingTrim {
            body: body.clone(),
            shortened: false,
            trimmed_from_tokens: None,
        };
    }
    let mut start = messages.len().saturating_sub(keep);
    let initial = start;
    while start < messages.len() && !is_valid_trim_start(&messages[start]) {
        start += 1;
    }
    if start >= messages.len() {
        start = initial;
        while start > 0 && !is_valid_trim_start(&messages[start]) {
            start -= 1;
        }
        if !is_valid_trim_start(&messages[start]) {
            return HousekeepingTrim {
                body: body.clone(),
                shortened: false,
                trimmed_from_tokens: None,
            };
        }
    }
    let mut slice: Vec<Value> = messages[start..].to_vec();
    drop_orphan_tool_results(&mut slice);
    if slice.len() == messages.len() {
        return HousekeepingTrim {
            body: body.clone(),
            shortened: false,
            trimmed_from_tokens: None,
        };
    }
    let mut copy = body.clone();
    if let Some(object) = copy.as_object_mut() {
        object.insert("messages".to_string(), Value::Array(slice));
    }
    HousekeepingTrim {
        body: copy,
        shortened: true,
        trimmed_from_tokens: Some(pre_tokens),
    }
}

fn drop_orphan_tool_results(messages: &mut Vec<Value>) {
    let mut known = std::collections::HashSet::new();
    for message in messages.iter() {
        let Some(parts) = message.get("content").and_then(Value::as_array) else {
            continue;
        };
        for part in parts {
            if part.get("type").and_then(Value::as_str) != Some("tool_use") {
                continue;
            }
            if let Some(id) = part.get("id").and_then(Value::as_str) {
                known.insert(id.to_string());
            }
        }
    }
    let last = messages.len().saturating_sub(1);
    for (index, message) in messages.iter_mut().enumerate() {
        if index == last {
            continue;
        }
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        parts.retain(|part| {
            if part.get("type").and_then(Value::as_str) != Some("tool_result") {
                return true;
            }
            part.get("tool_use_id")
                .and_then(Value::as_str)
                .is_some_and(|id| known.contains(id))
        });
    }
    messages.retain(|message| {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            return true;
        }
        match message.get("content") {
            Some(Value::Array(parts)) => !parts.is_empty(),
            Some(Value::String(text)) => !text.is_empty(),
            _ => true,
        }
    });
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

pub fn tool_names(body: &Value) -> Vec<String> {
    body.get("tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| tool_name(tool).map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

pub fn client_tool_labels(body: &Value) -> Vec<String> {
    let Some(tools) = body.get("tools").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut labels: Vec<String> = tools
        .iter()
        .filter_map(|tool| {
            if let Some(name) = tool_name(tool) {
                return Some(name.to_string());
            }
            tool.get("type").and_then(Value::as_str).map(str::to_string)
        })
        .collect();
    labels.sort();
    labels.dedup();
    labels
}

pub fn client_tool_names_csv(body: &Value) -> String {
    let joined = client_tool_labels(body).join(",");
    if joined.len() <= 2000 {
        joined
    } else {
        joined.chars().take(2000).collect()
    }
}

pub fn client_has_thinking(body: &Value) -> bool {
    if body.get("thinking").is_some() {
        return true;
    }
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return false;
    };
    messages.iter().any(|message| {
        message
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|parts| {
                parts.iter().any(|part| {
                    matches!(
                        part.get("type").and_then(Value::as_str),
                        Some("thinking" | "redacted_thinking")
                    )
                })
            })
    })
}

pub fn bg_signal(model: Option<&str>, patterns: &[String]) -> bool {
    let Some(model) = model else {
        return false;
    };
    let lower = model.to_ascii_lowercase();
    patterns
        .iter()
        .any(|pattern| lower.contains(&pattern.to_ascii_lowercase()))
}

pub fn server_tool_types(body: &Value) -> Vec<String> {
    let Some(tools) = body.get("tools").and_then(Value::as_array) else {
        return Vec::new();
    };
    tools
        .iter()
        .filter_map(|tool| {
            let ty = tool.get("type").and_then(Value::as_str)?;
            if tool.get("input_schema").is_some() {
                return None;
            }
            if ty.starts_with("web_search")
                || ty.starts_with("web_fetch")
                || ty.starts_with("code_execution")
            {
                Some(ty.to_string())
            } else {
                None
            }
        })
        .collect()
}

pub fn with_online_suffix(body: &Value) -> Value {
    let mut copy = body.clone();
    let Some(model) = copy
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return copy;
    };
    if model.contains(":online") {
        return copy;
    }
    if let Some(object) = copy.as_object_mut() {
        object.insert("model".to_string(), json!(format!("{model}:online")));
    }
    copy
}

pub fn max_tokens(body: &Value) -> u64 {
    body.get("max_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(4096)
}

pub fn preferred_model(body: &Value) -> Option<String> {
    body.get("model")
        .and_then(Value::as_str)
        .map(|model| catalog::bare_id(model).to_string())
}

fn tool_name(tool: &Value) -> Option<&str> {
    tool.get("name").and_then(Value::as_str).or_else(|| {
        tool.get("function")
            .and_then(|function| function.get("name"))
            .and_then(Value::as_str)
    })
}

pub fn with_model(body: &Value, model: &str) -> Value {
    let mut copy = body.clone();
    if let Some(object) = copy.as_object_mut() {
        object.insert("model".to_string(), json!(catalog::bare_id(model)));
    }
    copy
}

pub fn compaction_body(body: &Value, model: &str) -> Value {
    let mut copy = with_model(body, model);
    if let Some(object) = copy.as_object_mut() {
        object.insert("compaction".to_string(), json!({"type": "summarize"}));
        object.insert("stream".to_string(), json!(false));
    }
    copy
}

pub const DEFAULT_MAX_TOKENS: u64 = 8192;

pub const PROTECTED_STRIP_FIELDS: &[&str] = &[
    "tools",
    "tool_choice",
    "system",
    "messages",
    "max_tokens",
    "stop_sequences",
    "metadata",
];

pub struct ShapePlan<'a> {
    pub body: &'a Value,
    pub model: &'a str,
    pub previous_model: Option<&'a str>,
    pub models: Option<&'a OpenRouterModels>,
    pub provider_order: &'a [String],
    pub allow_fallbacks: bool,
    pub strip_fields: &'a [String],
    pub require_parameters: RequireParameters,
    pub default_max_tokens: u64,
}

pub struct ShapeResult {
    pub body: Value,
    pub stripped: Vec<String>,
}

fn default_strip_fields_ref() -> &'static [String] {
    static FIELDS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    FIELDS.get_or_init(catalog::default_strip_fields).as_slice()
}

impl<'a> ShapePlan<'a> {
    pub fn new(
        body: &'a Value,
        model: &'a str,
        previous_model: Option<&'a str>,
        models: Option<&'a OpenRouterModels>,
    ) -> Self {
        Self {
            body,
            model,
            previous_model,
            models,
            provider_order: &[],
            allow_fallbacks: true,
            strip_fields: default_strip_fields_ref(),
            require_parameters: RequireParameters::Always,
            default_max_tokens: DEFAULT_MAX_TOKENS,
        }
    }
}

pub(crate) struct ShapeInPlacePlan<'a> {
    pub model: &'a str,
    pub previous_model: Option<&'a str>,
    pub catalog: Option<&'a catalog::CachedCatalog>,
    pub provider_order: &'a [String],
    pub allow_fallbacks: bool,
    pub strip_fields: &'a [String],
    pub require_parameters: RequireParameters,
    pub default_max_tokens: u64,
}

pub fn shape(plan: ShapePlan<'_>) -> ShapeResult {
    let mut copy = plan.body.clone();
    let max_completion = catalog::max_completion_tokens(plan.models, plan.model);
    let supports_reasoning = catalog::supports_reasoning(plan.models, plan.model);
    let stripped = shape_in_place_inner(
        &mut copy,
        plan.model,
        plan.previous_model,
        max_completion,
        supports_reasoning,
        plan.provider_order,
        plan.allow_fallbacks,
        plan.strip_fields,
        plan.require_parameters,
        plan.default_max_tokens,
    );
    ShapeResult {
        body: copy,
        stripped,
    }
}

pub(crate) fn shape_in_place(body: &mut Value, plan: ShapeInPlacePlan<'_>) -> Vec<String> {
    let max_completion = catalog::cached_max_completion_tokens(plan.catalog, plan.model);
    let supports_reasoning = catalog::cached_supports_reasoning(plan.catalog, plan.model);
    shape_in_place_inner(
        body,
        plan.model,
        plan.previous_model,
        max_completion,
        supports_reasoning,
        plan.provider_order,
        plan.allow_fallbacks,
        plan.strip_fields,
        plan.require_parameters,
        plan.default_max_tokens,
    )
}

#[allow(clippy::too_many_arguments)]
fn shape_in_place_inner(
    body: &mut Value,
    model: &str,
    previous_model: Option<&str>,
    max_completion_tokens: Option<u64>,
    supports_reasoning: bool,
    provider_order: &[String],
    allow_fallbacks: bool,
    strip_fields: &[String],
    require_parameters: RequireParameters,
    default_max_tokens: u64,
) -> Vec<String> {
    if let Some(object) = body.as_object_mut() {
        object.insert("model".to_string(), json!(catalog::bare_id(model)));
    }
    fold_in_message_system(body);
    let model_changed = previous_model.is_some_and(|previous| !ids_match(previous, model));
    if model_changed {
        strip_thinking_blocks(body);
    }
    clamp_max_tokens_limit(body, max_completion_tokens, default_max_tokens);
    if !supports_reasoning {
        if let Some(object) = body.as_object_mut() {
            object.remove("thinking");
        }
    }
    let stripped = strip_configured_fields(body, strip_fields);
    apply_require_parameters(body, require_parameters);
    merge_provider_pin(body, provider_order, allow_fallbacks);
    stripped
}

/// Claude Code may put `role: system` inside `messages[]` (even after tool_result).
/// Some OpenRouter providers reject that; fold those entries into top-level `system`.
pub fn fold_in_message_system(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    let mut extras = Vec::new();
    messages.retain(|message| {
        if message.get("role").and_then(Value::as_str) != Some("system") {
            return true;
        }
        let text = content_text(message.get("content"));
        if !text.is_empty() {
            extras.push(text);
        }
        false
    });
    if extras.is_empty() {
        return;
    }
    let joined = extras.join("\n\n");
    let Some(object) = body.as_object_mut() else {
        return;
    };
    match object.get_mut("system") {
        Some(Value::String(existing)) => {
            if existing.is_empty() {
                *existing = joined;
            } else {
                existing.push_str("\n\n");
                existing.push_str(&joined);
            }
        }
        Some(Value::Array(parts)) => {
            parts.push(json!({"type": "text", "text": joined}));
        }
        _ => {
            object.insert("system".to_string(), json!(joined));
        }
    }
}

fn strip_configured_fields(body: &mut Value, fields: &[String]) -> Vec<String> {
    let Some(object) = body.as_object_mut() else {
        return Vec::new();
    };
    let mut removed = Vec::new();
    for key in fields {
        if PROTECTED_STRIP_FIELDS
            .iter()
            .any(|protected| protected.eq_ignore_ascii_case(key))
        {
            continue;
        }
        if object.remove(key).is_some() {
            removed.push(key.clone());
        }
    }
    removed.sort();
    removed.dedup();
    removed
}

fn apply_require_parameters(body: &mut Value, mode: RequireParameters) {
    match mode {
        RequireParameters::Never => return,
        RequireParameters::ToolsOnly => {
            let has_tools = body
                .get("tools")
                .and_then(Value::as_array)
                .is_some_and(|tools| !tools.is_empty());
            if !has_tools {
                return;
            }
        }
        RequireParameters::Always => {}
    }
    let Some(object) = body.as_object_mut() else {
        return;
    };
    match object.get_mut("provider") {
        Some(Value::Object(provider)) => {
            provider
                .entry("require_parameters")
                .or_insert_with(|| json!(true));
        }
        Some(_) => {
            object.insert("provider".to_string(), json!({"require_parameters": true}));
        }
        None => {
            object.insert("provider".to_string(), json!({"require_parameters": true}));
        }
    }
}

fn merge_provider_pin(body: &mut Value, provider_order: &[String], allow_fallbacks: bool) {
    if provider_order.is_empty() {
        return;
    }
    let Some(object) = body.as_object_mut() else {
        return;
    };
    let entry = object
        .entry("provider".to_string())
        .or_insert_with(|| json!({}));
    let Some(provider) = entry.as_object_mut() else {
        return;
    };
    provider
        .entry("order")
        .or_insert_with(|| json!(provider_order));
    provider
        .entry("allow_fallbacks")
        .or_insert_with(|| json!(allow_fallbacks));
}

fn strip_thinking_blocks(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    for message in messages {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(parts) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        parts.retain(|part| {
            !matches!(
                part.get("type").and_then(Value::as_str),
                Some("thinking" | "redacted_thinking")
            )
        });
    }
}

fn clamp_max_tokens_limit(
    body: &mut Value,
    max_completion_tokens: Option<u64>,
    default_max_tokens: u64,
) {
    let Some(object) = body.as_object_mut() else {
        return;
    };
    let requested = object
        .get("max_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(default_max_tokens);
    let value = match max_completion_tokens {
        Some(limit) => requested.min(limit),
        None => requested,
    };
    object.insert("max_tokens".to_string(), json!(value));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_tagged_blocks_handles_many_unclosed_tags_and_mixed_case() {
        let many_unclosed = format!("{}real question", "<Foo>".repeat(5_000));
        let stripped = strip_question_noise(&many_unclosed);
        assert!(stripped.ends_with("real question"));
        assert_eq!(stripped.matches("<Foo>").count(), 5_000);

        let no_gt = format!("{}keep", "<a ".repeat(5_000));
        assert_eq!(strip_question_noise(&no_gt), no_gt);

        let trailing_gt = format!("{}keep>", "<a ".repeat(5_000));
        assert_eq!(strip_question_noise(&trailing_gt), trailing_gt);

        let mixed = "<Note>drop me</note> keep <SelfClosing /> <Exact>a</exact>b</Exact> end";
        assert_eq!(strip_question_noise(mixed), "keep   end");
    }
}

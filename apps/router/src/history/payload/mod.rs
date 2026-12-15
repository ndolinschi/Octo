mod claude;
mod common;
mod decision;
mod envelope;
mod openai_chat;

use axum::http::HeaderMap;

use super::call_kind::CallKind;
use super::call_provider::CallProvider;

#[derive(Clone, Default)]
pub struct ParsedUsage {
    pub input_tokens: Option<super::TokenCount>,
    pub output_tokens: Option<super::TokenCount>,
    pub cost: Option<super::CostMicros>,
    pub or_cost: Option<super::CostMicros>,
    pub upstream_cost: Option<super::CostMicros>,
    pub is_byok: Option<bool>,
    pub upstream_provider: Option<String>,
    pub cache_read_tokens: Option<super::TokenCount>,
    pub cache_write_tokens: Option<super::TokenCount>,
    pub generation_id: Option<String>,
    /// The `model` the response says it was served by, when it carries one.
    pub model: Option<String>,
    pub input_includes_cache: bool,
}

impl ParsedUsage {
    pub(crate) const EMPTY: Self = Self {
        input_tokens: None,
        output_tokens: None,
        cost: None,
        or_cost: None,
        upstream_cost: None,
        is_byok: None,
        upstream_provider: None,
        cache_read_tokens: None,
        cache_write_tokens: None,
        generation_id: None,
        model: None,
        input_includes_cache: false,
    };
}

pub fn token_from_headers(headers: &HeaderMap) -> String {
    if let Some(value) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let secret = value
            .strip_prefix("Bearer ")
            .or_else(|| value.strip_prefix("bearer "))
            .unwrap_or(value);
        if !secret.is_empty() {
            return secret.to_string();
        }
    }
    if let Some(value) = headers.get("x-api-key").and_then(|v| v.to_str().ok()) {
        if !value.is_empty() {
            return value.to_string();
        }
    }
    String::new()
}

pub fn is_subagent(body: &serde_json::Value) -> bool {
    claude::is_subagent(body)
}

pub fn extract_model_fast(body: &[u8]) -> Option<String> {
    common::extract_model_fast(body)
}

pub fn describe_input(body: &str) -> (Option<String>, Option<String>) {
    common::describe_input(body)
}

pub fn usage_from_output(output: &str) -> ParsedUsage {
    common::usage_from_output(output)
}

pub fn usage_from_parts(prefix: &str, tail: &str, response_bytes: usize) -> ParsedUsage {
    common::usage_from_parts(prefix, tail, response_bytes)
}

pub struct DroppedStream<'a> {
    pub request_bytes: usize,
    pub prefix: &'a str,
    pub tail: &'a str,
    pub response_bytes: usize,
}

pub fn complete_dropped_usage(usage: ParsedUsage, stream: DroppedStream<'_>) -> ParsedUsage {
    common::complete_dropped_usage(usage, stream)
}

pub fn cost_micros_from_json(value: &serde_json::Value) -> Option<super::CostMicros> {
    common::cost_micros_from_json(value)
}

pub fn request_payload(kind: CallKind, provider: CallProvider, body: &str) -> String {
    let format = match (kind, provider) {
        (CallKind::Decision, CallProvider::OpenRouter) => "openrouter_decisions",
        (CallKind::Messages, _) | (_, CallProvider::Claude) => "anthropic_messages",
        (_, CallProvider::OpenAi | CallProvider::OpenRouter | CallProvider::Ollama) => {
            "openai_chat_completions"
        }
    };
    envelope::tagged_request_string(provider, format, body)
}

pub fn response_payload(
    kind: CallKind,
    provider: CallProvider,
    prefix: &str,
    tail: &str,
    response_bytes: usize,
) -> String {
    let inner = match (kind, provider) {
        (CallKind::Decision, CallProvider::OpenRouter) => {
            decision::response(prefix, tail, response_bytes)
        }
        (CallKind::Messages, _) | (_, CallProvider::Claude) => {
            claude::response(prefix, tail, response_bytes)
        }
        (_, CallProvider::OpenAi | CallProvider::OpenRouter | CallProvider::Ollama) => {
            openai_chat::response(prefix, tail, response_bytes)
        }
    };
    envelope::tagged_string(provider, inner)
}

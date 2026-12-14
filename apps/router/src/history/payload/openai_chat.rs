use serde_json::Value;

use super::common;

pub fn response(prefix: &str, tail: &str, response_bytes: usize) -> Value {
    common::streaming_response("openai_chat_completions", prefix, tail, response_bytes)
}

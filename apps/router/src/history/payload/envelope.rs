use serde::Serialize;
use serde_json::{json, value::RawValue, Value};

use super::super::call_provider::CallProvider;

pub fn tagged(provider: CallProvider, payload: Value) -> Value {
    json!({
        "provider": provider.as_str(),
        "payload": payload,
    })
}

pub fn tagged_string(provider: CallProvider, payload: Value) -> String {
    serde_json::to_string(&tagged(provider, payload)).unwrap_or_else(|_| {
        json!({
            "provider": provider.as_str(),
            "payload": null,
        })
        .to_string()
    })
}

#[derive(Serialize)]
struct RawRequestEnvelope<'a> {
    provider: &'a str,
    payload: RawRequestPayload<'a>,
}

#[derive(Serialize)]
struct RawRequestPayload<'a> {
    format: &'a str,
    body: &'a RawValue,
}

#[derive(Serialize)]
struct FallbackRequestEnvelope<'a> {
    provider: &'a str,
    payload: FallbackRequestPayload<'a>,
}

#[derive(Serialize)]
struct FallbackRequestPayload<'a> {
    format: &'a str,
    body: RawFallback<'a>,
}

#[derive(Serialize)]
struct RawFallback<'a> {
    raw: &'a str,
}

/// Encodes `{"provider": ..., "payload": {"format": ..., "body": <raw json>}}` directly via
/// `serde_json::value::RawValue` without allocating a `Value` DOM tree for large request bodies.
pub fn tagged_request_string(provider: CallProvider, format: &str, body: &str) -> String {
    if let Ok(raw) = serde_json::from_str::<&RawValue>(body) {
        if let Ok(encoded) = serde_json::to_string(&RawRequestEnvelope {
            provider: provider.as_str(),
            payload: RawRequestPayload { format, body: raw },
        }) {
            return encoded;
        }
    }
    serde_json::to_string(&FallbackRequestEnvelope {
        provider: provider.as_str(),
        payload: FallbackRequestPayload {
            format,
            body: RawFallback { raw: body },
        },
    })
    .unwrap_or_else(|_| {
        json!({
            "provider": provider.as_str(),
            "payload": null,
        })
        .to_string()
    })
}

use std::io::{self, Write};
use std::sync::Arc;

use reqwest::Client;
use serde_json::Value;

use crate::providers::openrouter::{fetch_models, DEFAULT_MODELS_URL};

use super::super::catalog::CachedCatalog;
use super::Auto;

fn is_openrouter_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    parsed.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("openrouter.ai")
            || host.to_ascii_lowercase().ends_with(".openrouter.ai")
    })
}

pub(super) async fn load(
    auto: &Auto,
    client: &Client,
    decisions_url: &str,
) -> Option<Arc<CachedCatalog>> {
    let (fresh, stale, backed_off) = {
        let guard = auto.catalog_read();
        (
            guard.fresh_arc(),
            guard.stale_arc(),
            guard.in_failure_backoff(),
        )
    };
    if let Some(catalog) = fresh {
        return Some(catalog);
    }
    if !is_openrouter_url(decisions_url) {
        return None;
    }
    // Stale-while-revalidate: serve cached catalog immediately and refresh once in background.
    if let Some(stale) = stale {
        if !backed_off {
            if let Ok(permit) = auto.catalog_fetch.clone().try_lock_owned() {
                let auto = auto.clone();
                let client = client.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    match fetch_models(&client, DEFAULT_MODELS_URL, None).await {
                        Ok(models) => {
                            auto.seed_catalog_sync(models);
                        }
                        Err(_) => {
                            auto.record_catalog_failure();
                        }
                    }
                });
            }
        }
        return Some(stale);
    }
    if backed_off {
        return None;
    }
    // Single-flight cold fetch so concurrent misses don't thundering-herd OpenRouter.
    let _fetch_guard = auto.catalog_fetch.lock().await;
    {
        let guard = auto.catalog_read();
        if let Some(catalog) = guard.fresh_arc() {
            return Some(catalog);
        }
        if guard.in_failure_backoff() {
            return None;
        }
    }
    match fetch_models(client, DEFAULT_MODELS_URL, None).await {
        Ok(models) => Some(auto.seed_catalog_sync(models)),
        Err(_) => {
            auto.record_catalog_failure();
            None
        }
    }
}

struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn json_byte_len(value: &Value) -> usize {
    let mut counter = CountingWriter(0);
    let _ = serde_json::to_writer(&mut counter, value);
    counter.0
}

pub(super) fn counted_bytes(body: &Value) -> usize {
    let system = body.get("system").map_or(0, json_byte_len);
    let messages = body.get("messages").map_or(0, json_byte_len);
    let tools = body.get("tools").map_or(0, json_byte_len);
    system + messages + tools
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn counting_writer_matches_to_string_len_exactly() {
        let samples = [
            json!({}),
            json!({
                "system": "You are a helpful assistant with \"quotes\" and \n newlines and emoji 🚀",
                "messages": [
                    {"role": "user", "content": [{"type": "text", "text": "hello\\world\t123"}]},
                    {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"path": "src/main.rs", "limit": 100, "flag": true, "extra": null}}]}
                ],
                "tools": [{"name": "Read", "input_schema": {"type": "object", "properties": {"path": {"type": "string"}}}}]
            }),
            json!({
                "messages": [{"role": "user", "content": "plain"}]
            }),
        ];
        for body in samples {
            let expected = body
                .get("system")
                .map(Value::to_string)
                .unwrap_or_default()
                .len()
                + body
                    .get("messages")
                    .map(Value::to_string)
                    .unwrap_or_default()
                    .len()
                + body
                    .get("tools")
                    .map(Value::to_string)
                    .unwrap_or_default()
                    .len();
            assert_eq!(counted_bytes(&body), expected);
        }
    }
}

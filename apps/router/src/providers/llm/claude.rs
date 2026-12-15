use axum::{
    body::{Body, Bytes},
    http::{request::Parts, Request, Response},
};
use reqwest::Client;

use serde_json::Value;

use crate::history::{is_subagent as anthropic_subagent, CallObserve};
use crate::providers::utils::{
    apply_anthropic_messages_auth, forward_content_type, proxy_post, proxy_post_bytes,
};
use crate::proxy::error::ProxyError;

#[derive(Clone)]
pub struct Claude {
    messages_url: String,
    default_api_version: String,
    max_body_bytes: usize,
}

pub fn is_subagent(body: &Value) -> bool {
    anthropic_subagent(body)
}

impl Claude {
    pub fn new(messages_url: String, default_api_version: String, max_body_bytes: usize) -> Self {
        Self {
            messages_url,
            default_api_version,
            max_body_bytes,
        }
    }

    pub fn messages_url(&self) -> &str {
        &self.messages_url
    }

    pub async fn forward_messages(
        &self,
        client: &Client,
        request: Request<Body>,
        observe: Option<CallObserve>,
    ) -> Result<Response<Body>, ProxyError> {
        let default_api_version = self.default_api_version.clone();
        let url = self.messages_url.clone();
        let max_body_bytes = self.max_body_bytes;
        proxy_post(
            client,
            &url,
            max_body_bytes,
            request,
            move |mut upstream, parts| {
                upstream = apply_anthropic_messages_auth(upstream, parts);
                upstream = match parts.headers.get("anthropic-version") {
                    Some(value) => upstream.header("anthropic-version", value),
                    None => upstream.header("anthropic-version", &default_api_version),
                };
                forward_content_type(upstream, parts)
            },
            observe,
        )
        .await
    }

    pub async fn forward_messages_bytes(
        &self,
        client: &Client,
        parts: Parts,
        body_bytes: Bytes,
        observe: Option<CallObserve>,
    ) -> Result<Response<Body>, ProxyError> {
        let default_api_version = self.default_api_version.clone();
        let url = self.messages_url.clone();
        proxy_post_bytes(
            client,
            &url,
            parts,
            body_bytes,
            move |mut upstream, parts| {
                upstream = apply_anthropic_messages_auth(upstream, parts);
                upstream = match parts.headers.get("anthropic-version") {
                    Some(value) => upstream.header("anthropic-version", value),
                    None => upstream.header("anthropic-version", &default_api_version),
                };
                forward_content_type(upstream, parts)
            },
            observe,
        )
        .await
    }
}

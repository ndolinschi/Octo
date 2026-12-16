use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{redirect::Policy, Method};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{watch, Mutex};
use url::Url;

const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_SSE_CONNECT_TIMEOUT_MS: u64 = 15_000;
const MAX_SSE_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum ProxyError {
    #[error("invalid url: {0}")]
    InvalidUrl(String),
    #[error("origin not allowed: {0}")]
    OriginDenied(String),
    #[error("invalid method: {0}")]
    InvalidMethod(String),
    #[error("invalid header: {0}")]
    InvalidHeader(String),
    #[error("invalid base64 body: {0}")]
    InvalidBody(String),
    #[error("request failed: {0}")]
    RequestFailed(String),
}

/// Normalizes any HTTP/HTTPS URL or origin string into `scheme://host[:port]`.
pub fn normalize_origin(raw: &str) -> Result<String, ProxyError> {
    let parsed = Url::parse(raw.trim()).map_err(|e| ProxyError::InvalidUrl(e.to_string()))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(ProxyError::InvalidUrl(format!(
                "unsupported scheme: {other}"
            )))
        }
    }
    let origin = parsed.origin();
    if !origin.is_tuple() {
        return Err(ProxyError::InvalidUrl("opaque origin".to_string()));
    }
    Ok(origin.ascii_serialization())
}

#[derive(Clone, Default)]
pub struct OriginAllowList {
    allowed: Arc<RwLock<HashSet<String>>>,
}

impl OriginAllowList {
    pub fn allow_origin(&self, origin_or_url: &str) -> Result<String, ProxyError> {
        let normalized = normalize_origin(origin_or_url)?;
        if let Ok(mut guard) = self.allowed.write() {
            guard.insert(normalized.clone());
        }
        Ok(normalized)
    }

    pub fn remove_origin(&self, origin_or_url: &str) -> Result<(), ProxyError> {
        let normalized = normalize_origin(origin_or_url)?;
        if let Ok(mut guard) = self.allowed.write() {
            guard.remove(&normalized);
        }
        Ok(())
    }

    pub fn is_allowed(&self, target_url: &str) -> bool {
        let Ok(normalized) = normalize_origin(target_url) else {
            return false;
        };
        self.allowed
            .read()
            .map(|g| g.contains(&normalized))
            .unwrap_or(false)
    }

    pub fn list(&self) -> Vec<String> {
        self.allowed
            .read()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyRequest {
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body_base64: Option<String>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body_base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
    pub retry: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SseFramePayload {
    pub id: String,
    pub event: Option<String>,
    pub data: String,
    pub last_event_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SseErrorPayload {
    pub id: String,
    pub message: String,
    pub status: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SseClosePayload {
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub enum SseSinkEvent {
    Open(String),
    Event(SseFramePayload),
    Error(SseErrorPayload),
    Close(SseClosePayload),
}

/// Incremental WHATWG Server-Sent Events parser safe for UTF-8 split across HTTP chunks.
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    bom_checked: bool,
    event_type: Option<String>,
    data_lines: Vec<String>,
    has_data: bool,
    last_id: Option<String>,
    retry: Option<u64>,
}

impl SseParser {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<ParsedSseEvent> {
        let mut slice = chunk;
        if !self.bom_checked {
            self.bom_checked = true;
            if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
                slice = &slice[3..];
            }
        }
        self.buf.extend_from_slice(slice);

        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n' || b == b'\r') {
            let line_bytes: Vec<u8> = self.buf.drain(..pos).collect();
            // Consume '\n', or '\r' + optional '\n'.
            if !self.buf.is_empty() {
                let first = self.buf.remove(0);
                if first == b'\r' && self.buf.first() == Some(&b'\n') {
                    self.buf.remove(0);
                }
            }
            if line_bytes.len() > MAX_SSE_LINE_BYTES {
                self.reset_event();
                continue;
            }
            let line = String::from_utf8_lossy(&line_bytes);
            if line.is_empty() {
                if let Some(ev) = self.dispatch() {
                    out.push(ev);
                }
                continue;
            }
            if line.starts_with(':') {
                continue;
            }
            let (field, raw_val) = match line.split_once(':') {
                Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
                None => (line.as_ref(), ""),
            };
            match field {
                "event" => {
                    self.event_type = Some(raw_val.to_string());
                }
                "data" => {
                    self.data_lines.push(raw_val.to_string());
                    self.has_data = true;
                }
                "id" => {
                    if !raw_val.contains('\0') {
                        self.last_id = Some(raw_val.to_string());
                    }
                }
                "retry" => {
                    if !raw_val.is_empty() && raw_val.bytes().all(|b| b.is_ascii_digit()) {
                        if let Ok(ms) = raw_val.parse::<u64>() {
                            self.retry = Some(ms);
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn dispatch(&mut self) -> Option<ParsedSseEvent> {
        let emit = self.has_data || !self.data_lines.is_empty();
        let data = self.data_lines.join("\n");
        let event = self.event_type.take();
        let retry = self.retry.take();
        self.data_lines.clear();
        self.has_data = false;
        if !emit {
            return None;
        }
        Some(ParsedSseEvent {
            event,
            data,
            id: self.last_id.clone(),
            retry,
        })
    }

    fn reset_event(&mut self) {
        self.event_type = None;
        self.data_lines.clear();
        self.has_data = false;
        self.retry = None;
    }
}

pub struct HttpProxy {
    client: reqwest::Client,
    sse_client: reqwest::Client,
    origins: OriginAllowList,
    sse_streams: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl HttpProxy {
    pub fn new(origins: OriginAllowList) -> Result<Self, ProxyError> {
        let client = reqwest::Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| ProxyError::RequestFailed(e.to_string()))?;
        let sse_client = reqwest::Client::builder()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_millis(DEFAULT_SSE_CONNECT_TIMEOUT_MS))
            .build()
            .map_err(|e| ProxyError::RequestFailed(e.to_string()))?;
        Ok(Self {
            client,
            sse_client,
            origins,
            sse_streams: Mutex::new(HashMap::new()),
        })
    }

    pub fn origins(&self) -> &OriginAllowList {
        &self.origins
    }

    pub async fn request(&self, req: ProxyRequest) -> Result<ProxyResponse, ProxyError> {
        if !self.origins.is_allowed(&req.url) {
            return Err(ProxyError::OriginDenied(req.url));
        }
        let method = Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|e| ProxyError::InvalidMethod(e.to_string()))?;
        let mut header_map = HeaderMap::new();
        for (k, v) in &req.headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|e| ProxyError::InvalidHeader(e.to_string()))?;
            let val =
                HeaderValue::from_str(v).map_err(|e| ProxyError::InvalidHeader(e.to_string()))?;
            header_map.insert(name, val);
        }

        let mut builder = self
            .client
            .request(method, &req.url)
            .headers(header_map)
            .timeout(Duration::from_millis(
                req.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
            ));

        if let Some(b64) = &req.body_base64 {
            let bytes = BASE64
                .decode(b64)
                .map_err(|e| ProxyError::InvalidBody(e.to_string()))?;
            builder = builder.body(bytes);
        }

        let resp = builder
            .send()
            .await
            .map_err(|e| ProxyError::RequestFailed(e.to_string()))?;
        let status = resp.status().as_u16();
        let mut headers = Vec::new();
        for (k, v) in resp.headers() {
            if let Ok(s) = v.to_str() {
                headers.push((k.as_str().to_string(), s.to_string()));
            }
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| ProxyError::RequestFailed(e.to_string()))?;
        Ok(ProxyResponse {
            status,
            headers,
            body_base64: BASE64.encode(&bytes),
        })
    }

    pub async fn open_sse<F>(
        &self,
        id: String,
        url: String,
        headers: HashMap<String, String>,
        mut emit: F,
    ) -> Result<(), ProxyError>
    where
        F: FnMut(SseSinkEvent) + Send + 'static,
    {
        if !self.origins.is_allowed(&url) {
            return Err(ProxyError::OriginDenied(url));
        }
        let mut header_map = HeaderMap::new();
        header_map.insert(
            HeaderName::from_static("accept"),
            HeaderValue::from_static("text/event-stream"),
        );
        header_map.insert(
            HeaderName::from_static("cache-control"),
            HeaderValue::from_static("no-cache"),
        );
        for (k, v) in &headers {
            let name = HeaderName::from_bytes(k.as_bytes())
                .map_err(|e| ProxyError::InvalidHeader(e.to_string()))?;
            let val =
                HeaderValue::from_str(v).map_err(|e| ProxyError::InvalidHeader(e.to_string()))?;
            header_map.insert(name, val);
        }

        let (cancel_tx, mut cancel_rx) = watch::channel(false);
        {
            let mut guard = self.sse_streams.lock().await;
            if let Some(prev) = guard.insert(id.clone(), cancel_tx) {
                let _ = prev.send(true);
            }
        }

        let client = self.sse_client.clone();
        tokio::spawn(async move {
            let req_fut = client.get(&url).headers(header_map).send();
            let resp = tokio::select! {
                _ = cancel_rx.changed() => {
                    emit(SseSinkEvent::Close(SseClosePayload { id, reason: "closed".to_string() }));
                    return;
                }
                res = req_fut => res,
            };

            let resp = match resp {
                Ok(r) => r,
                Err(e) => {
                    emit(SseSinkEvent::Error(SseErrorPayload {
                        id: id.clone(),
                        message: e.to_string(),
                        status: None,
                    }));
                    emit(SseSinkEvent::Close(SseClosePayload {
                        id,
                        reason: "connect_error".to_string(),
                    }));
                    return;
                }
            };

            let status = resp.status();
            if !status.is_success() {
                let code = status.as_u16();
                emit(SseSinkEvent::Error(SseErrorPayload {
                    id: id.clone(),
                    message: format!("HTTP {code}"),
                    status: Some(code),
                }));
                emit(SseSinkEvent::Close(SseClosePayload {
                    id,
                    reason: format!("http_{code}"),
                }));
                return;
            }

            emit(SseSinkEvent::Open(id.clone()));
            let mut parser = SseParser::default();
            let mut stream = resp.bytes_stream();
            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            emit(SseSinkEvent::Close(SseClosePayload { id, reason: "closed".to_string() }));
                            break;
                        }
                    }
                    next = stream.next() => {
                        match next {
                            Some(Ok(bytes)) => {
                                for frame in parser.push(&bytes) {
                                    emit(SseSinkEvent::Event(SseFramePayload {
                                        id: id.clone(),
                                        event: frame.event,
                                        data: frame.data,
                                        last_event_id: frame.id,
                                    }));
                                }
                            }
                            Some(Err(e)) => {
                                emit(SseSinkEvent::Error(SseErrorPayload {
                                    id: id.clone(),
                                    message: e.to_string(),
                                    status: None,
                                }));
                                emit(SseSinkEvent::Close(SseClosePayload { id, reason: "stream_error".to_string() }));
                                break;
                            }
                            None => {
                                emit(SseSinkEvent::Close(SseClosePayload { id, reason: "eof".to_string() }));
                                break;
                            }
                        }
                    }
                }
            }
        });

        Ok(())
    }

    pub async fn close_sse(&self, id: &str) {
        let sender = {
            let mut guard = self.sse_streams.lock().await;
            guard.remove(id)
        };
        if let Some(tx) = sender {
            let _ = tx.send(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::{HeaderMap as AxumHeaders, StatusCode};
    use axum::response::sse::{Event, KeepAlive, Sse};
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use futures_util::stream;
    use std::convert::Infallible;
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    #[test]
    fn origin_allow_list_normalizes_and_checks() {
        let list = OriginAllowList::default();
        let norm = list
            .allow_origin("http://192.168.1.50:8799/some/path")
            .expect("allow");
        assert_eq!(norm, "http://192.168.1.50:8799");
        assert!(list.is_allowed("http://192.168.1.50:8799/v1/projects"));
        assert!(!list.is_allowed("http://192.168.1.50:8790/v1/projects"));
        assert!(!list.is_allowed("https://evil.example/v1/projects"));
        assert!(list.allow_origin("ftp://host").is_err());

        list.remove_origin("http://192.168.1.50:8799")
            .expect("remove");
        assert!(!list.is_allowed("http://192.168.1.50:8799/v1/projects"));
    }

    #[test]
    fn sse_parser_handles_multiline_utf8_and_crlf() {
        let mut parser = SseParser::default();
        let mut events =
            parser.push(b"\xEF\xBB\xBF: comment\r\nevent: update\r\nid: 42\r\nretry: 2500\r\n");
        assert!(events.is_empty());

        // Split multi-byte UTF-8 emoji across chunks.
        let line = "data: hello 🚀\ndata: world\r\n\r\n".as_bytes();
        let split = 13;
        events.extend(parser.push(&line[..split]));
        assert!(events.is_empty());
        events.extend(parser.push(&line[split..]));

        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event.as_deref(), Some("update"));
        assert_eq!(events[0].id.as_deref(), Some("42"));
        assert_eq!(events[0].retry, Some(2500));
        assert_eq!(events[0].data, "hello 🚀\nworld");

        // Block without data dispatches nothing, and empty data dispatches "".
        let more = parser.push(b"event: noop\n\ndata:\n\n");
        assert_eq!(more.len(), 1);
        assert_eq!(more[0].data, "");
        assert_eq!(more[0].event, None);
    }

    async fn spawn_test_server() -> String {
        async fn echo_post(
            headers: AxumHeaders,
            body: Bytes,
        ) -> (StatusCode, Json<serde_json::Value>) {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let text = String::from_utf8_lossy(&body).to_string();
            (
                StatusCode::CREATED,
                Json(serde_json::json!({ "auth": auth, "body": text })),
            )
        }

        async fn redirect_handler() -> (StatusCode, AxumHeaders, &'static str) {
            let mut h = AxumHeaders::new();
            h.insert(
                "location",
                "https://example.org/evil".parse().expect("header"),
            );
            (StatusCode::FOUND, h, "")
        }

        async fn sse_handler(
            State(msg): State<String>,
        ) -> Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>> {
            let s = stream::iter(vec![
                Ok(Event::default().id("1").event("ping").data(msg)),
                Ok(Event::default().id("2").data("second")),
            ]);
            Sse::new(s).keep_alive(KeepAlive::default())
        }

        let app = Router::new()
            .route("/echo", post(echo_post))
            .route("/redir", get(redirect_handler))
            .route("/events", get(sse_handler))
            .with_state("hello-sse".to_string());

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn proxy_request_enforces_origins_forwards_headers_and_no_redirects() {
        let base = spawn_test_server().await;
        let origins = OriginAllowList::default();
        origins.allow_origin(&base).expect("allow");
        let proxy = HttpProxy::new(origins).expect("proxy");

        // Denied origin rejected before network call
        let denied = proxy
            .request(ProxyRequest {
                method: "GET".to_string(),
                url: "http://127.0.0.1:1/health".to_string(),
                headers: HashMap::new(),
                body_base64: None,
                timeout_ms: None,
            })
            .await;
        assert!(matches!(denied, Err(ProxyError::OriginDenied(_))));

        // Allowed POST forwards headers + binary/UTF-8 body
        let mut hdrs = HashMap::new();
        hdrs.insert("Authorization".to_string(), "Bearer tok_123".to_string());
        let resp = proxy
            .request(ProxyRequest {
                method: "POST".to_string(),
                url: format!("{base}/echo"),
                headers: hdrs,
                body_base64: Some(BASE64.encode(b"payload-ok")),
                timeout_ms: Some(5000),
            })
            .await
            .expect("echo");
        assert_eq!(resp.status, 201);
        let decoded = BASE64.decode(&resp.body_base64).expect("b64");
        let v: serde_json::Value = serde_json::from_slice(&decoded).expect("json");
        assert_eq!(v["auth"], "Bearer tok_123");
        assert_eq!(v["body"], "payload-ok");

        // Redirects are not followed
        let redir = proxy
            .request(ProxyRequest {
                method: "GET".to_string(),
                url: format!("{base}/redir"),
                headers: HashMap::new(),
                body_base64: None,
                timeout_ms: Some(5000),
            })
            .await
            .expect("redir");
        assert_eq!(redir.status, 302);
    }

    #[tokio::test]
    async fn proxy_sse_streams_events_and_closes() {
        let base = spawn_test_server().await;
        let origins = OriginAllowList::default();
        origins.allow_origin(&base).expect("allow");
        let proxy = HttpProxy::new(origins).expect("proxy");

        let (tx, mut rx) = mpsc::unbounded_channel();
        proxy
            .open_sse(
                "s1".to_string(),
                format!("{base}/events"),
                HashMap::new(),
                move |ev| {
                    let _ = tx.send(ev);
                },
            )
            .await
            .expect("open sse");

        let first = rx.recv().await.expect("open");
        assert!(matches!(first, SseSinkEvent::Open(ref id) if id == "s1"));
        let ev1 = rx.recv().await.expect("ev1");
        match ev1 {
            SseSinkEvent::Event(f) => {
                assert_eq!(f.event.as_deref(), Some("ping"));
                assert_eq!(f.data, "hello-sse");
                assert_eq!(f.last_event_id.as_deref(), Some("1"));
            }
            other => panic!("unexpected sse msg: {other:?}"),
        }
        let ev2 = rx.recv().await.expect("ev2");
        match ev2 {
            SseSinkEvent::Event(f) => {
                assert_eq!(f.event, None);
                assert_eq!(f.data, "second");
            }
            other => panic!("unexpected sse msg: {other:?}"),
        }
        proxy.close_sse("s1").await;
    }
}

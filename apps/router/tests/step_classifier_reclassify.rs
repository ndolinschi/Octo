//! Local-model reclassify `applied` / `decided_by` (same model and tools).
#![cfg(feature = "ml-onnx")]

mod support;

use axum::{
    body::{to_bytes, Body},
    http::{header, Request as HttpRequest, StatusCode},
    response::Response,
    routing::post,
    Router,
};
use octo::routes;
use octo::state::AppState;
use serde_json::{json, Value};
use std::net::SocketAddr;
use support::sample_config;
use tokio::net::TcpListener;
use tower::ServiceExt;

const PLAIN_OK: &str = r#"{"type":"message","role":"assistant","content":[],"usage":{"input_tokens":100,"output_tokens":7}}"#;
// pragma: allowlist secret
const JEV_LOW: &str = r#"{"is_hard":{"noul":0.1},"is_easy":{"noul":0.9}}"#;

struct Mock {
    addr: SocketAddr,
}

async fn spawn_mock() -> Mock {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route(
            "/v1/messages",
            post(|| async { (StatusCode::OK, PLAIN_OK) }),
        )
        .route(
            "/v1/decisions",
            post(|| async { ([(header::CONTENT_TYPE, "application/json")], JEV_LOW) }),
        );
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Mock { addr }
}

fn config_for(addr: SocketAddr) -> octo::config::Config {
    let mut config = sample_config(256 * 1024);
    config.openrouter_messages_url = format!("http://{addr}/v1/messages");
    config.openrouter_decisions_url = format!("http://{addr}/v1/decisions");
    config.llm_messages_backend = "openrouter".to_string();
    config.autoroute_low_model = "low-model".into();
    config.autoroute_mid_model = "mid-model".into();
    config.autoroute_high_model = "high-model".into();
    config
}

async fn post_messages(state: &AppState, body: &Value) -> Response {
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/autoroute/v1/messages")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer sk-test")
        .body(Body::from(serde_json::to_vec(body).unwrap()))
        .unwrap();
    routes::router(state.clone())
        .oneshot(request)
        .await
        .unwrap()
}

async fn get_call(state: &AppState, id: &str) -> (StatusCode, Value) {
    let request = HttpRequest::builder()
        .method("GET")
        .uri(format!("/autoroute/v1/calls/{id}"))
        .body(Body::empty())
        .unwrap();
    let response = routes::router(state.clone())
        .oneshot(request)
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn header_id(response: &Response) -> String {
    response
        .headers()
        .get("x-octo-request-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string()
}

#[cfg(feature = "ml-onnx")]
#[tokio::test]
async fn local_model_reclassify_same_model_marks_applied() {
    let Some(models) = std::env::var("OCTO_ML_MODELS_DIR")
        .ok()
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    if !std::path::Path::new(&models)
        .join("octo_router_v7_int8.onnx")
        .is_file()
    {
        return;
    }
    let mock = spawn_mock().await;
    let mut config = config_for(mock.addr);
    config.autoroute_ml_composition.v7_model_dir = models;
    config.autoroute_ml_composition.step_classifier =
        octo::auto::ml_composition::StepClassifier::LocalModel;
    let state = AppState::new(config).unwrap();
    let session = "reclassify-same";
    let tools =
        json!([{"name": "read", "description": "read", "input_schema": {"type": "object"}}]);
    let first = json!({
        "model": "client-model",
        "max_tokens": 16,
        "tools": tools,
        "metadata": {"user_id": format!("{{\"session_id\":\"{session}\"}}")},
        "messages": [{"role": "user", "content": "find the bug in apps/router/src"}]
    });
    let first_resp = post_messages(&state, &first).await;
    assert_eq!(first_resp.status(), StatusCode::OK);
    let _ = to_bytes(first_resp.into_body(), usize::MAX).await.unwrap();
    let follow_up = json!({
        "model": "client-model",
        "max_tokens": 16,
        "tools": tools,
        "metadata": {"user_id": format!("{{\"session_id\":\"{session}\"}}")},
        "messages": [
            {"role": "user", "content": "find the bug in apps/router/src"},
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": "any update on the router bug?"}
        ]
    });
    let response = post_messages(&state, &follow_up).await;
    assert_eq!(response.status(), StatusCode::OK);
    let id = header_id(&response);
    let _ = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let (status, row) = get_call(&state, &id).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(row["classifier"]["source"], "local_model");
    assert_eq!(row["classifier"]["applied"], true);
    assert_eq!(row["decided_by"], "reclassify");
}

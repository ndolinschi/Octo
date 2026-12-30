//! Call-record `classifier` field on the messages main chain (JEV vs local_model).

mod support;

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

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
use support::sample_config;
use tokio::net::TcpListener;
use tower::ServiceExt;

const PLAIN_OK: &str = r#"{"type":"message","role":"assistant","content":[],"usage":{"input_tokens":100,"output_tokens":7}}"#;
// pragma: allowlist secret
const JEV_LOW: &str = r#"{"is_hard":{"noul":0.1},"is_easy":{"noul":0.9}}"#;

struct Mock {
    addr: SocketAddr,
    jev_hits: Arc<Mutex<u32>>,
}

async fn spawn_mock(jev: &'static str) -> Mock {
    let jev_hits = Arc::new(Mutex::new(0u32));
    let hits = jev_hits.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .route(
            "/v1/messages",
            post(|| async { (StatusCode::OK, PLAIN_OK) }),
        )
        .route(
            "/v1/decisions",
            post(move || {
                let hits = hits.clone();
                async move {
                    *hits.lock().unwrap() += 1;
                    ([(header::CONTENT_TYPE, "application/json")], jev)
                }
            }),
        );
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    Mock { addr, jev_hits }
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

fn session_turn(session: &str) -> Value {
    json!({
        "model": "client-model",
        "max_tokens": 16,
        "metadata": {"user_id": format!("{{\"session_id\":\"{session}\"}}")},
        "messages": [{"role": "user", "content": "find the bug in apps/router/src"}]
    })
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

#[tokio::test]
async fn jev_step_classifier_on_call_record_by_default() {
    let mock = spawn_mock(JEV_LOW).await;
    let state = AppState::new(config_for(mock.addr)).unwrap();
    let response = post_messages(&state, &session_turn("jev-clf")).await;
    assert_eq!(response.status(), StatusCode::OK);
    let id = header_id(&response);
    let _ = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(*mock.jev_hits.lock().unwrap(), 1);
    let (status, row) = get_call(&state, &id).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(row["classifier"]["source"], "jev");
    assert_eq!(row["classifier"]["model"], "typesafe/jev-1.13");
}

#[cfg(feature = "ml-onnx")]
#[tokio::test]
async fn local_model_step_classifier_on_call_record() {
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
    let mock = spawn_mock(JEV_LOW).await;
    let mut config = config_for(mock.addr);
    config.autoroute_ml_composition.v7_model_dir = models;
    config.autoroute_ml_composition.step_classifier =
        octo::auto::ml_composition::StepClassifier::LocalModel;
    let state = AppState::new(config).unwrap();
    let response = post_messages(&state, &session_turn("local-clf")).await;
    assert_eq!(response.status(), StatusCode::OK);
    let id = header_id(&response);
    let _ = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(*mock.jev_hits.lock().unwrap(), 0);
    let (status, row) = get_call(&state, &id).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(row["trigger"], "classify");
    assert_eq!(row["classifier"]["source"], "local_model");
    assert_eq!(row["classifier"]["applied"], true);
    assert_eq!(row["decided_by"], "classify");
    assert!(row["classifier"]["model"]
        .as_str()
        .unwrap()
        .starts_with("onnx:"));
}

#[cfg(feature = "ml-onnx")]
#[tokio::test]
async fn local_model_orchestrator_tier_hint_records_decided_by_without_classifier() {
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
    let mock = spawn_mock(JEV_LOW).await;
    let mut config = config_for(mock.addr);
    config.autoroute_ml_composition.v7_model_dir = models;
    config.autoroute_ml_composition.step_classifier =
        octo::auto::ml_composition::StepClassifier::LocalModel;
    let state = AppState::new(config).unwrap();
    let body = json!({
        "model": "client-model",
        "max_tokens": 16,
        "metadata": {"user_id": "{\"session_id\":\"ml-hint-only\"}"},
        "messages": [{"role": "user", "content": "find the bug in apps/router/src"}]
    });
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/autoroute/v1/messages")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer sk-test")
        .header("x-octo-tier-hint", "balanced")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap();
    let response = routes::router(state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let id = header_id(&response);
    let _ = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    assert_eq!(*mock.jev_hits.lock().unwrap(), 0);
    let (status, row) = get_call(&state, &id).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert!(row.get("classifier").is_none() || row["classifier"].is_null());
    assert_eq!(row["trigger"], "hint");
    assert_eq!(row["decided_by"], "hint");
}

#[cfg(feature = "ml-onnx")]
#[tokio::test]
async fn local_model_sub_agent_hint_when_classifier_loses_invariant() {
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
    let mock = spawn_mock(JEV_LOW).await;
    let mut config = config_for(mock.addr);
    config.autoroute_ml_composition.v7_model_dir = models;
    config.autoroute_ml_composition.step_classifier =
        octo::auto::ml_composition::StepClassifier::LocalModel;
    let state = AppState::new(config).unwrap();
    let body = json!({
        "model": "client-model",
        "max_tokens": 16,
        "metadata": {"user_id": "{\"session_id\":\"ml-sub-hint\"}"},
        "messages": [{"role": "user", "content": "rename a local variable"}]
    });
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/autoroute/v1/messages")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer sk-test")
        .header("x-octo-agent-role", "sub")
        .header("x-octo-tier-hint", "balanced")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap();
    let response = routes::router(state.clone())
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let id = header_id(&response);
    let _ = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let (status, row) = get_call(&state, &id).await;
    assert_eq!(status, StatusCode::OK, "{row}");
    assert_eq!(row["trigger"], "hint");
    assert_eq!(row["decided_by"], "hint");
    assert_eq!(row["classifier"]["applied"], false);
    let db = row["decided_by"].as_str().unwrap();
    let applied = row["classifier"]["applied"].as_bool() == Some(true);
    let clf_won = db == "classify" || db == "reclassify";
    assert_eq!(clf_won, applied);
}

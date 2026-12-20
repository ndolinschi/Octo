mod support;

use std::time::Duration;

use axum::{
    body::{to_bytes, Body},
    http::{header, Request as HttpRequest, StatusCode},
};
use octo::auto::ml_composition::{
    cascade_route, compute_cliff_aware_cost_usd, context_rot_penalty, detect_non_english, profile,
    CascadeMode, CliffCostInput, CompactionConfig, EscalationLadderStateMachine,
    FastMultinomialClassifier, MlRouterSignal, ModelConfig, OctoHybridContextPolicy, SessionState,
    StepTelemetry,
};
use octo::routes;
use octo::state::AppState;
use serde_json::{json, Value};
use support::sample_config;
use tower::ServiceExt;

async fn call(state: &AppState, uri: &str, body: Value) -> (StatusCode, Value) {
    let response = routes::router(state.clone())
        .oneshot(
            HttpRequest::builder()
                .method("POST")
                .uri(uri)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(serde_json::to_vec(&body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn get(state: &AppState, uri: &str) -> (StatusCode, Value) {
    let response = routes::router(state.clone())
        .oneshot(
            HttpRequest::builder()
                .method("GET")
                .uri(uri)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[test]
fn v7_v8_v9a_config_normalization() {
    let v7_text = include_str!("../src/auto/ml_composition/v7_production_config.json");
    let v7 = ModelConfig::parse_json(v7_text, None, "quality_q97").unwrap();
    assert_eq!(v7.max_len, 512);
    assert_eq!(v7.head_len, 160);
    assert_eq!(v7.preset.tau_low, 0.77);

    let v9_text = include_str!("fixtures/v9a_router_config.json");
    let v9 = ModelConfig::parse_json(v9_text, None, "quality_q97").unwrap();
    assert_eq!(v9.max_len, 1024);
    assert_eq!(v9.head_len, 256);
}

#[test]
fn unicode_language_switch() {
    let (en, _) = detect_non_english("Fix the unit tests in src/main.rs");
    assert!(!en);
    let (cyr, hint) = detect_non_english("Исправь ошибку в модуле");
    assert!(cyr);
    assert_eq!(hint, "cyrillic");
}

#[test]
fn cascade_unified_strict_and_eval_lift() {
    let probs = [0.9, 0.2, 0.1];
    assert_eq!(
        cascade_route(probs, 2, 0.5, 0.5, CascadeMode::UnifiedStrict),
        2
    );
    let tier = cascade_route(probs, 0, 0.5, 0.5, CascadeMode::UnifiedStrict);
    assert_eq!(tier, 0);
}

#[test]
fn layer2_ratchet_and_subagent_offload() {
    let mut sm = EscalationLadderStateMachine::new(Default::default(), Default::default(), 3_500);
    let ml = MlRouterSignal {
        tier: 0,
        effort: 0,
        exec_mode: 1,
        p_low: 0.9,
        p_mid: 0.1,
        p_high: 0.05,
    };
    let tel = StepTelemetry {
        step_idx: 1,
        tokens_in: 4_000,
        tokens_out: 200,
        ..Default::default()
    };
    let dec = sm.step(&tel, &ml, None);
    assert!(dec.use_subagent);
    assert_eq!(dec.uncached_input_tokens, 2_500);
}

#[test]
fn layer3_cliff_guard_and_cost_math() {
    let policy = OctoHybridContextPolicy::new(
        FastMultinomialClassifier::embedded(),
        profile("frontier_200k_cliff"),
    );
    let (_, probs) = policy.decide(&SessionState::default());
    assert_eq!(probs.len(), 5);
    let (cost, crossed) = compute_cliff_aware_cost_usd(&CliffCostInput::legacy_tier2(
        2, 150_000, 60_000, 500, 0, 200_000, 0.10, 2.0, 1.5,
    ));
    assert!(crossed);
    assert!(cost > 0.0);
    let penalty = context_rot_penalty(120_000, 1.0, &CompactionConfig::default());
    assert!(penalty > 0.0);
    let p = profile("haiku_100k_cliff");
    assert_eq!(p.c_cliff, 100_000);
}

#[tokio::test]
async fn learned_route_api_integration() {
    let mut config = sample_config(256 * 1024);
    config.autoroute_delegation.classifier = "learned".into();
    let state = AppState::new(config).unwrap();
    let (status, value) = call(
        &state,
        "/autoroute/v1/route",
        json!({
            "budget_key": "test-key",
            "task": {"title": "Refactor architecture"},
            "candidates": [{"id": "api-high", "kind": "api", "tier": "deep"}]
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(value["classifier"], "learned");
    assert!(value["ml_router"]["probabilities"].is_array());
}

#[tokio::test]
async fn compose_step_and_session_snapshot() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let (status, value) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "prompt": "Run tests",
            "telemetry": {
                "step_idx": 1,
                "tokens_in": 1200,
                "tokens_out": 400,
                "consecutive_test_failures": 3
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let session_id = value["session_id"].as_str().unwrap();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let (get_status, snap) = get(
        &state,
        &format!("/autoroute/v1/compose/sessions/{session_id}"),
    )
    .await;
    assert_eq!(get_status, StatusCode::OK);
    assert_eq!(snap["economics"]["step_count"], 1);
    let (ctx_status, ctx) = call(
        &state,
        "/autoroute/v1/compose/context",
        json!({
            "pricing_profile": "frontier_200k_cliff",
            "state": {
                "context_tokens": 190_000,
                "tool_output_tokens": 90_000,
                "maskable_tool_tokens": 40_000,
                "estimated_remaining_turns": 8,
                "upcoming_tool_tokens": 0,
                "cache_hit_streak": 5,
                "stale_turn_ratio": 0.1,
                "topic_similarity_drop": 0.1
            }
        }),
    )
    .await;
    assert_eq!(ctx_status, StatusCode::OK);
    assert!(ctx["probabilities"].is_array());
}

#[tokio::test]
async fn compose_rejects_invalid_short_session_fields() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let (status, _) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "prompt": "x",
            "telemetry": {"step_idx": 1, "tokens_in": 100, "tokens_out": 10},
            "cache_ttl": "forever"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status2, _) = call(
        &state,
        "/autoroute/v1/compose/context",
        json!({
            "state": {
                "context_tokens": 1000,
                "tool_output_tokens": 0,
                "maskable_tool_tokens": 0,
                "estimated_remaining_turns": 5,
                "upcoming_tool_tokens": 0,
                "cache_hit_streak": 0,
                "stale_turn_ratio": 0.0,
                "topic_similarity_drop": 0.0
            },
            "expected_turns_hint": 0
        }),
    )
    .await;
    assert_eq!(status2, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn compose_step_preserves_short_inputs_on_turn_two() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let (status, value) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "prompt": "short task",
            "telemetry": {"step_idx": 1, "tokens_in": 1200, "tokens_out": 200},
            "cache_ttl": "1h",
            "declared_short_task": true,
            "expected_turns_hint": 3
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let session_id = value["session_id"].as_str().unwrap();
    let (status2, value2) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "session_id": session_id,
            "prompt": "short task turn 2",
            "telemetry": {"step_idx": 2, "tokens_in": 800, "tokens_out": 150}
        }),
    )
    .await;
    assert_eq!(status2, StatusCode::OK);
    assert_eq!(value2["decision"]["cache_ttl"], "1h");
    assert_eq!(value2["decision"]["short_1h"], true);
}

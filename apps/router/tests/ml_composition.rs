mod support;

use std::time::Duration;

use axum::routing::post;
use axum::Router;
use axum::{
    body::{to_bytes, Body},
    http::{header, Request as HttpRequest, StatusCode},
};
use octo::auto::ml_composition::{
    cascade_route, compaction_call_cost, compute_cliff_aware_cost_usd, context_rot_penalty,
    default_v7_config, detect_non_english, profile, validate_session_id, validate_sidecar_url,
    CascadeMode, CliffCostInput, CompactionConfig, EscalationLadderStateMachine,
    FastMultinomialClassifier, HttpSidecarBackend, Layer1Router, MlCompositionSettings,
    MlRouterBackend, MlRouterSignal, ModelConfig, OctoHybridContextPolicy, SessionState,
    StepTelemetry, MAX_REMAINING_TURNS, MAX_SESSIONS, SIDECAR_RESPONSE_MAX_BYTES,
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
    let (amedee, _) = detect_non_english(
        "On what day, month, and year did Amédée Gibaud, a French chess master, die?",
    );
    assert!(!amedee);
    assert!(!en);
    let (cyr, hint) = detect_non_english("Исправь ошибку в модуле");
    assert!(cyr);
    assert_eq!(hint, "cyrillic");
}

#[test]
fn classifier_cascade_mode_respects_override() {
    let settings = MlCompositionSettings {
        cascade_mode: CascadeMode::UnifiedStrict,
        classifier_cascade_mode: Some(CascadeMode::UnifiedStrict),
        ..Default::default()
    };
    let layer1 = Layer1Router::from_settings(&settings).expect("layer1");
    let unified_tier = cascade_route([0.2, 0.5, 0.8], 0, 0.1, 0.5, settings.cascade_mode, "v7");
    let classifier_tier = cascade_route(
        [0.2, 0.5, 0.8],
        0,
        0.1,
        0.5,
        settings.classifier_cascade_mode.unwrap(),
        "v7",
    );
    assert_eq!(classifier_tier, unified_tier);
    let high_effort_low_prob = [0.9, 0.1, 0.05];
    let unified_high = cascade_route(
        high_effort_low_prob,
        2,
        0.5,
        0.5,
        CascadeMode::UnifiedStrict,
        "v7",
    );
    let eval_lift_high = cascade_route(
        high_effort_low_prob,
        2,
        0.5,
        0.5,
        CascadeMode::EvalLift,
        "v7",
    );
    assert_ne!(unified_high, eval_lift_high);
    let default_settings = MlCompositionSettings {
        cascade_mode: CascadeMode::UnifiedStrict,
        ..Default::default()
    };
    let _default_classifier = Layer1Router::from_settings(&default_settings).expect("layer1");
    drop(layer1);
}

#[test]
fn cascade_unified_strict_and_eval_lift() {
    let probs = [0.9, 0.2, 0.1];
    assert_eq!(
        cascade_route(probs, 2, 0.5, 0.5, CascadeMode::UnifiedStrict, "v7"),
        2
    );
    let tier = cascade_route(probs, 0, 0.5, 0.5, CascadeMode::UnifiedStrict, "v7");
    assert_eq!(tier, 0);

    let high_effort_low_prob = [0.9, 0.1, 0.05];
    assert_eq!(
        cascade_route(
            high_effort_low_prob,
            2,
            0.5,
            0.5,
            CascadeMode::UnifiedStrict,
            "v7"
        ),
        2
    );
    assert_eq!(
        cascade_route(
            high_effort_low_prob,
            2,
            0.5,
            0.5,
            CascadeMode::EvalLift,
            "v7"
        ),
        1
    );
    let mid_tau = [0.2, 0.7, 0.1];
    assert_eq!(
        cascade_route(mid_tau, 1, 0.5, 0.6, CascadeMode::EvalLift, "v7"),
        1
    );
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

fn context_eval_body(context_tokens: u32, maskable_tool_tokens: u32, remaining: u32) -> Value {
    json!({
        "pricing_profile": "frontier_200k_cliff",
        "state": {
            "context_tokens": context_tokens,
            "tool_output_tokens": context_tokens / 2,
            "maskable_tool_tokens": maskable_tool_tokens,
            "estimated_remaining_turns": remaining,
            "upcoming_tool_tokens": 0,
            "cache_hit_streak": 1,
            "stale_turn_ratio": 0.1,
            "topic_similarity_drop": 0.1
        }
    })
}

#[tokio::test]
async fn context_eval_survives_extreme_context_tokens() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    for tokens in [250_000u32, 500_000, u32::MAX] {
        let (status, body) = call(
            &state,
            "/autoroute/v1/compose/context",
            context_eval_body(tokens, 1_000, 4),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "tokens={tokens}");
        assert_eq!(body["probabilities"].as_array().unwrap().len(), 5);
    }
}

#[tokio::test]
async fn context_eval_small_context_and_oversized_maskable() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let (status, _) = call(
        &state,
        "/autoroute/v1/compose/context",
        context_eval_body(3_500, 50_000, 3),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn compose_rejects_excessive_remaining_turns_and_bad_session_id() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let (status, _) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "prompt": "hello",
            "remaining_turns_est": u32::MAX
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "session_id": "not..valid/../traversal",
            "prompt": "hello",
            "remaining_turns_est": 4
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let long_id = "a".repeat(129);
    let (status, _) = call(
        &state,
        "/autoroute/v1/compose/step",
        json!({
            "session_id": long_id,
            "prompt": "hello"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn session_registry_enforces_max_sessions() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let first_id = "sess_registry_0000".to_string();
    for i in 0..=MAX_SESSIONS {
        let sid = format!("sess_registry_{i:04}");
        let (status, _) = call(
            &state,
            "/autoroute/v1/compose/step",
            json!({ "session_id": sid, "prompt": "step" }),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let count = state.ml_composition.sessions.session_count().await;
    assert!(count <= MAX_SESSIONS);
    let (status, _) = get(
        &state,
        &format!("/autoroute/v1/compose/sessions/{first_id}"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[test]
fn session_id_and_sidecar_url_validation() {
    assert!(validate_session_id("compose-abc_123").is_ok());
    assert!(validate_session_id("").is_err());
    assert!(validate_session_id("bad/id").is_err());
    assert!(validate_sidecar_url("http://127.0.0.1:9/infer").is_ok());
    assert!(validate_sidecar_url("ftp://example.com").is_err());
    assert!(validate_sidecar_url("http://169.254.169.254/").is_err());
    assert!(validate_sidecar_url("http://metadata.google.internal/").is_err());
    assert!(validate_sidecar_url("http://user:pass@127.0.0.1:9/").is_err());
    for blocked in [
        "http://[fe80::1]/",
        "http://[::ffff:169.254.169.254]/",
        "http://metadata.google.internal./",
        "http://0.0.0.0/",
        "http://[::]/",
    ] {
        assert!(
            validate_sidecar_url(blocked).is_err(),
            "expected reject: {blocked}"
        );
    }
}

#[test]
fn compaction_call_cost_handles_small_context_without_underflow() {
    let p = profile("frontier_200k_cliff");
    for &ctx in &[3_500u32, 203_500] {
        let (cost, c_new) = compaction_call_cost(ctx, &p, ctx > 10_000, 6_000);
        assert!(cost.is_finite(), "ctx={ctx}");
        assert!(c_new > 0, "ctx={ctx}");
    }
}

#[test]
fn session_state_normalize_keeps_upcoming_above_context() {
    let mut state = SessionState {
        context_tokens: 5_000,
        upcoming_tool_tokens: 50_000,
        maskable_tool_tokens: 60_000,
        ..Default::default()
    };
    state.normalize();
    assert_eq!(state.upcoming_tool_tokens, 50_000);
    assert_eq!(state.maskable_tool_tokens, 5_000);
}

#[tokio::test]
async fn layer3_remaining_turns_cap_matches_api_limit() {
    let policy = OctoHybridContextPolicy::new(
        FastMultinomialClassifier::embedded(),
        profile("frontier_200k_cliff"),
    );
    let mut state = SessionState {
        context_tokens: 80_000,
        tool_output_tokens: 40_000,
        maskable_tool_tokens: 30_000,
        estimated_remaining_turns: u32::MAX,
        stale_turn_ratio: 0.2,
        topic_similarity_drop: 0.1,
        upcoming_tool_tokens: 0,
        avg_new_tokens_per_turn: 4_000,
        avg_out_tokens_per_turn: 800,
        turns_since_last_action: 6,
        ..Default::default()
    };
    state.normalize();
    assert_eq!(state.estimated_remaining_turns, MAX_REMAINING_TURNS);
    let (action, _) = policy.decide(&state);
    assert!(matches!(
        action,
        octo::auto::ml_composition::ContextAction::Keep
            | octo::auto::ml_composition::ContextAction::MaskOldToolOutputs
            | octo::auto::ml_composition::ContextAction::CompactSummarize
    ));
}

async fn spawn_infer_server(
    handler: impl Fn() -> Value + Send + Sync + 'static,
) -> (String, tokio::task::JoinHandle<()>) {
    let state_handler = std::sync::Arc::new(handler);
    let app = Router::new().route(
        "/infer",
        post({
            let state_handler = state_handler.clone();
            move || {
                let state_handler = state_handler.clone();
                async move { axum::Json((state_handler)()) }
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), handle)
}

const SENTINEL_TIER: [f64; 3] = [2.0, 0.5, -1.0];
const SENTINEL_DELTA: [f64; 2] = [0.1, 0.05];
const SENTINEL_EFFORT: [f64; 3] = [0.0, 0.2, -0.3];
const SENTINEL_EXEC: [f64; 3] = [0.5, -0.2, -0.5];

fn sentinel_sidecar_json() -> Value {
    json!({
        "tier_logits": SENTINEL_TIER,
        "delta_probs": SENTINEL_DELTA,
        "effort_logits": SENTINEL_EFFORT,
        "exec_logits": SENTINEL_EXEC,
    })
}

#[tokio::test]
async fn http_sidecar_valid_response_used() {
    let (url, _srv) = spawn_infer_server(sentinel_sidecar_json).await;
    let backend = HttpSidecarBackend::new(url).unwrap();
    let cfg = default_v7_config();
    let (raw, meta) = backend.infer("refactor architecture", &cfg).await;
    assert_eq!(meta.model_used, "http_sidecar");
    assert_eq!(raw.tier_logits, SENTINEL_TIER);
    assert_eq!(raw.delta_probs, SENTINEL_DELTA);
    assert_eq!(raw.effort_logits, SENTINEL_EFFORT);
    assert_eq!(raw.exec_logits, SENTINEL_EXEC);
}

#[tokio::test]
async fn http_sidecar_rejects_redirect_non_success_nan_and_oversized() {
    let cfg = default_v7_config();

    let redirect_app = Router::new().route(
        "/infer",
        post(|| async {
            (
                StatusCode::FOUND,
                [("location", "http://127.0.0.1:1/evil")],
                axum::Json(json!({})),
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, redirect_app).await.unwrap();
    });
    let redirect_backend = HttpSidecarBackend::new(redirect_url).unwrap();
    let (redirect_raw, _) = redirect_backend.infer("test", &cfg).await;
    assert!(redirect_raw.tier_logits.iter().all(|v| v.is_finite()));

    let (fail_url, _) = spawn_infer_server(|| {
        json!({
            "tier_logits": [f64::NAN, 0.0, 0.0],
            "delta_probs": [0.1, 0.05],
            "effort_logits": [0.0, 0.0, 0.0],
            "exec_logits": [0.0, 0.0, 0.0]
        })
    })
    .await;
    let nan_backend = HttpSidecarBackend::new(fail_url).unwrap();
    let (nan_raw, _) = nan_backend.infer("test", &cfg).await;
    assert!(!nan_raw.tier_logits[0].is_nan());

    let oversize = "x".repeat(80 * 1024);
    let (big_url, _) = spawn_infer_server(move || {
        json!({
            "tier_logits": [0.0, 0.0, 0.0],
            "payload": oversize
        })
    })
    .await;
    let big_backend = HttpSidecarBackend::new(big_url).unwrap();
    let (big_raw, _) = big_backend.infer("test", &cfg).await;
    assert!(big_raw.tier_logits.iter().all(|v| v.is_finite()));

    let error_app = Router::new().route(
        "/infer",
        post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, axum::Json(json!({}))) }),
    );
    let err_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let err_url = format!("http://{}", err_listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(err_listener, error_app).await.unwrap();
    });
    let err_backend = HttpSidecarBackend::new(err_url).unwrap();
    let (err_raw, _) = err_backend.infer("test", &cfg).await;
    assert!(err_raw.tier_logits.iter().all(|v| v.is_finite()));
}

#[tokio::test]
async fn http_sidecar_streaming_rejects_oversized_bodies() {
    let cfg = default_v7_config();
    let payload = serde_json::to_vec(&sentinel_sidecar_json()).unwrap();
    let oversized = payload
        .into_iter()
        .chain(std::iter::repeat(b' '))
        .take(SIDECAR_RESPONSE_MAX_BYTES + 1)
        .collect::<Vec<_>>();

    let cl_app = Router::new().route(
        "/infer",
        post(move || {
            let oversized = oversized.clone();
            async move {
                (
                    StatusCode::OK,
                    [(
                        axum::http::header::CONTENT_LENGTH,
                        oversized.len().to_string(),
                    )],
                    oversized,
                )
            }
        }),
    );
    let cl_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cl_url = format!("http://{}", cl_listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(cl_listener, cl_app).await.unwrap();
    });
    let cl_backend = HttpSidecarBackend::new(cl_url).unwrap();
    let (cl_raw, _) = cl_backend.infer("test", &cfg).await;
    assert_ne!(cl_raw.tier_logits, SENTINEL_TIER);

    let mut padded_json = serde_json::to_vec(&sentinel_sidecar_json()).unwrap();
    while padded_json.len() <= SIDECAR_RESPONSE_MAX_BYTES {
        padded_json.push(b' ');
    }
    let split_at = padded_json.len() / 2;
    let chunk_a = padded_json[..split_at].to_vec();
    let chunk_b = padded_json[split_at..].to_vec();

    let chunk_app = Router::new().route(
        "/infer",
        post(move || {
            let chunk_a = chunk_a.clone();
            let chunk_b = chunk_b.clone();
            async move {
                let stream = futures_util::stream::iter(vec![
                    Ok::<_, std::convert::Infallible>(axum::body::Bytes::from(chunk_a)),
                    Ok(axum::body::Bytes::from(chunk_b)),
                ]);
                axum::body::Body::from_stream(stream)
            }
        }),
    );
    let chunk_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let chunk_url = format!("http://{}", chunk_listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(chunk_listener, chunk_app).await.unwrap();
    });
    let chunk_backend = HttpSidecarBackend::new(chunk_url).unwrap();
    let (chunk_raw, _) = chunk_backend.infer("test", &cfg).await;
    assert_ne!(chunk_raw.tier_logits, SENTINEL_TIER);
}

#[tokio::test]
async fn compose_step_layer3_survives_large_tokens_in() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    for initial in [0u32, 3_500] {
        let mut body = json!({
            "prompt": "run compaction path",
            "enable_layer3": true,
            "telemetry": {
                "step_idx": 1,
                "tokens_in": 200_000,
                "tokens_out": 2_000
            }
        });
        if initial > 0 {
            body["initial_context_tokens"] = json!(initial);
        }
        let (status, _) = call(&state, "/autoroute/v1/compose/step", body).await;
        assert_eq!(status, StatusCode::OK, "initial={initial}");
    }
}

#[tokio::test]
async fn context_eval_extreme_upcoming_and_avg_new_without_overflow() {
    let state = AppState::new(sample_config(256 * 1024)).unwrap();
    let (status, body) = call(
        &state,
        "/autoroute/v1/compose/context",
        json!({
            "pricing_profile": "frontier_200k_cliff",
            "state": {
                "context_tokens": u32::MAX,
                "tool_output_tokens": 1_000,
                "maskable_tool_tokens": 1_000,
                "estimated_remaining_turns": 8,
                "upcoming_tool_tokens": 50_000,
                "avg_new_tokens_per_turn": 4_000,
                "avg_out_tokens_per_turn": 800,
                "stale_turn_ratio": 0.1,
                "topic_similarity_drop": 0.1
            }
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["probabilities"].as_array().unwrap().len(), 5);
}

#[tokio::test]
async fn compose_endpoints_return_413_when_body_exceeds_limit() {
    let state = AppState::new(sample_config(512)).unwrap();
    let huge_prompt = "x".repeat(600);
    for path in [
        "/autoroute/v1/compose/step",
        "/autoroute/v1/compose/context",
    ] {
        let (status, _) = call(
            &state,
            path,
            json!({ "prompt": huge_prompt, "state": { "context_tokens": 1_000 } }),
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "path={path}");
    }
}

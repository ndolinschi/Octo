use axum::{
    body::to_bytes,
    extract::{Path, Request, State},
    http::StatusCode,
    Json,
};
use serde::Serialize;

use crate::state::AppState;

use super::layer3::profile;
use super::session::{
    new_session_id, short_inputs_from_context_request, short_session_patch_from_request,
    validate_short_session_patch, ComposeStepRequest, ComposeStepResponse, ContextEvalRequest,
    SessionEconomics,
};
use super::short_session::{
    evaluate_octo_short_session_rule_v1, resolve_warm_cache_for_context,
    short_session_prompt_prefix_tokens,
};
use super::validate::{validate_remaining_turns, validate_session_id};

#[derive(Serialize)]
pub struct ContextEvalResponse {
    pub action: &'static str,
    pub probabilities: [f64; 5],
    pub pricing_profile: String,
    pub cache_write_enabled: bool,
    pub cache_ttl: String,
    pub min_cache_prefix_tokens: u64,
    pub cache_write_multiplier: f64,
    pub n_star_cache: f64,
    pub short_session_rule: &'static str,
}

#[derive(Serialize)]
pub struct SessionSnapshotResponse {
    pub session_id: String,
    pub economics: SessionEconomics,
    pub live_context_tokens: Option<u32>,
    pub cache_write_enabled: Option<bool>,
    pub cache_ttl: Option<String>,
    pub min_cache_prefix_tokens: Option<u64>,
    pub cache_write_multiplier: Option<f64>,
    pub n_star_cache: Option<f64>,
    pub short_session_rule: Option<&'static str>,
}

fn bad_request(msg: impl Into<String>) -> (StatusCode, String) {
    (StatusCode::BAD_REQUEST, msg.into())
}

fn map_body_limit_error(err: axum::Error) -> (StatusCode, String) {
    let msg = err.to_string();
    if msg.contains("length limit") {
        (StatusCode::PAYLOAD_TOO_LARGE, msg)
    } else {
        (
            StatusCode::BAD_REQUEST,
            format!("request body unreadable: {msg}"),
        )
    }
}

pub async fn compose_step(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<ComposeStepResponse>, (StatusCode, String)> {
    let max_body = state.config.max_body_bytes;
    let bytes = to_bytes(request.into_body(), max_body)
        .await
        .map_err(map_body_limit_error)?;
    let body: ComposeStepRequest = serde_json::from_slice(&bytes)
        .map_err(|err| bad_request(format!("invalid compose step request: {err}")))?;

    validate_remaining_turns(body.remaining_turns_est)
        .map_err(|msg| bad_request(msg.to_string()))?;

    let patch = short_session_patch_from_request(&body);
    validate_short_session_patch(&patch).map_err(|msg| bad_request(msg.to_string()))?;

    let session_id = match body.session_id.as_deref() {
        None | Some("") => new_session_id(),
        Some(id) => {
            validate_session_id(id).map_err(|msg| bad_request(msg.to_string()))?;
            id.to_string()
        }
    };

    let engine = &state.ml_composition.engine;
    let settings = &engine.settings;
    let initial = if body.initial_context_tokens > 0 {
        body.initial_context_tokens
    } else {
        3_500
    };

    let l1 = engine.layer1.route(&body.prompt).await;

    let step_input = super::session::ComposeStepInput {
        prompt: body.prompt,
        telemetry: body.telemetry,
        remaining_turns_est: body.remaining_turns_est,
        stale_turn_ratio: body.stale_turn_ratio,
        topic_similarity_drop: body.topic_similarity_drop,
        upcoming_tool_tokens: body.upcoming_tool_tokens,
    };

    let (decision, economics) = state
        .ml_composition
        .sessions
        .with_session(
            &session_id,
            settings,
            initial,
            body.enable_layer2,
            body.enable_layer3,
            Some(patch),
            |session| {
                let decision = session.step(engine, &step_input, &l1);
                let economics = session.economics().clone();
                (decision, economics)
            },
        )
        .await
        .map_err(|msg| bad_request(msg.to_string()))?;

    Ok(Json(ComposeStepResponse {
        session_id,
        decision,
        economics,
    }))
}

pub async fn compose_context(
    State(state): State<AppState>,
    request: Request,
) -> Result<Json<ContextEvalResponse>, (StatusCode, String)> {
    let max_body = state.config.max_body_bytes;
    let bytes = to_bytes(request.into_body(), max_body)
        .await
        .map_err(map_body_limit_error)?;
    let mut body: ContextEvalRequest = serde_json::from_slice(&bytes)
        .map_err(|err| bad_request(format!("invalid context eval request: {err}")))?;
    validate_remaining_turns(body.state.estimated_remaining_turns)
        .map_err(|msg| bad_request(msg.to_string()))?;
    body.state.normalize();

    let inputs =
        short_inputs_from_context_request(&body).map_err(|msg| bad_request(msg.to_string()))?;

    let profile_name = if body.pricing_profile.is_empty() {
        "frontier_200k_cliff"
    } else {
        &body.pricing_profile
    };
    let mut policy = state.ml_composition.engine.context_policy.clone();
    policy.pricing = profile(profile_name);
    let (action, probs) = policy.decide(&body.state);
    let turn_index = body.turn_index.unwrap_or(body.state.turn_index.max(1));
    let step_in = body.next_step_tokens_in.unwrap_or(0);
    let prefix = short_session_prompt_prefix_tokens(body.state.context_tokens, step_in);
    let warm_cache = resolve_warm_cache_for_context(body.warm_cache, body.state.cache_hit_streak);
    let short = evaluate_octo_short_session_rule_v1(turn_index, prefix, warm_cache, &inputs);

    Ok(Json(ContextEvalResponse {
        action: action.as_str(),
        probabilities: probs,
        pricing_profile: profile_name.to_string(),
        cache_write_enabled: short.cache_write_enabled,
        cache_ttl: short.cache_ttl.as_str().to_string(),
        min_cache_prefix_tokens: short.min_cache_prefix_tokens,
        cache_write_multiplier: short.cache_write_multiplier,
        n_star_cache: short.n_star_cache,
        short_session_rule: short.rule_version,
    }))
}

pub async fn compose_session(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
) -> Result<Json<SessionSnapshotResponse>, StatusCode> {
    validate_session_id(&session_id).map_err(|_| StatusCode::BAD_REQUEST)?;
    let (economics, live_context_tokens) = state
        .ml_composition
        .sessions
        .snapshot(&session_id)
        .await
        .ok_or(StatusCode::NOT_FOUND)?;
    let short = state
        .ml_composition
        .sessions
        .last_short_outcome(&session_id)
        .await;
    Ok(Json(SessionSnapshotResponse {
        session_id,
        economics,
        live_context_tokens: Some(live_context_tokens),
        cache_write_enabled: short.as_ref().map(|s| s.cache_write_enabled),
        cache_ttl: short.as_ref().map(|s| s.cache_ttl.as_str().to_string()),
        min_cache_prefix_tokens: short.as_ref().map(|s| s.min_cache_prefix_tokens),
        cache_write_multiplier: short.as_ref().map(|s| s.cache_write_multiplier),
        n_star_cache: short.as_ref().map(|s| s.n_star_cache),
        short_session_rule: short.as_ref().map(|s| s.rule_version),
    }))
}

use axum::{
    extract::{Path, State},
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

pub async fn compose_step(
    State(state): State<AppState>,
    Json(body): Json<ComposeStepRequest>,
) -> Result<Json<ComposeStepResponse>, (StatusCode, String)> {
    let patch = short_session_patch_from_request(&body);
    validate_short_session_patch(&patch)
        .map_err(|msg| (StatusCode::BAD_REQUEST, msg.to_string()))?;

    let engine = &state.ml_composition.engine;
    let settings = &engine.settings;
    let session_id = body
        .session_id
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(new_session_id);
    let initial = if body.initial_context_tokens > 0 {
        body.initial_context_tokens
    } else {
        3_500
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
                let decision = session.step(
                    engine,
                    &super::session::ComposeStepInput {
                        prompt: body.prompt.clone(),
                        telemetry: body.telemetry.clone(),
                        remaining_turns_est: body.remaining_turns_est,
                        stale_turn_ratio: body.stale_turn_ratio,
                        topic_similarity_drop: body.topic_similarity_drop,
                        upcoming_tool_tokens: body.upcoming_tool_tokens,
                    },
                );
                let economics = session.economics().clone();
                (decision, economics)
            },
        )
        .map_err(|msg| (StatusCode::BAD_REQUEST, msg.to_string()))?;
    Ok(Json(ComposeStepResponse {
        session_id,
        decision,
        economics,
    }))
}

pub async fn compose_context(
    State(state): State<AppState>,
    Json(body): Json<ContextEvalRequest>,
) -> Result<Json<ContextEvalResponse>, (StatusCode, String)> {
    let inputs = short_inputs_from_context_request(&body)
        .map_err(|msg| (StatusCode::BAD_REQUEST, msg.to_string()))?;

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
    let economics = state
        .ml_composition
        .sessions
        .economics_snapshot(&session_id)
        .ok_or(StatusCode::NOT_FOUND)?;
    let live_context_tokens = state.ml_composition.sessions.live_context(&session_id);
    let short = state
        .ml_composition
        .sessions
        .last_short_outcome(&session_id);
    Ok(Json(SessionSnapshotResponse {
        session_id,
        economics,
        live_context_tokens,
        cache_write_enabled: short.map(|s| s.cache_write_enabled),
        cache_ttl: short.map(|s| s.cache_ttl.as_str().to_string()),
        min_cache_prefix_tokens: short.map(|s| s.min_cache_prefix_tokens),
        cache_write_multiplier: short.map(|s| s.cache_write_multiplier),
        n_star_cache: short.map(|s| s.n_star_cache),
        short_session_rule: short.map(|s| s.rule_version),
    }))
}

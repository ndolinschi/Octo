use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use serde::Serialize;

use crate::state::AppState;

use super::layer3::profile;
use super::session::{
    new_session_id, ComposeStepRequest, ComposeStepResponse, ContextEvalRequest, SessionEconomics,
};

#[derive(Serialize)]
pub struct ContextEvalResponse {
    pub action: &'static str,
    pub probabilities: [f64; 5],
    pub pricing_profile: String,
}

#[derive(Serialize)]
pub struct SessionSnapshotResponse {
    pub session_id: String,
    pub economics: SessionEconomics,
    pub live_context_tokens: Option<u32>,
}

pub async fn compose_step(
    State(state): State<AppState>,
    Json(body): Json<ComposeStepRequest>,
) -> Result<Json<ComposeStepResponse>, (StatusCode, String)> {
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
    let (decision, economics) = state.ml_composition.sessions.with_session(
        &session_id,
        settings,
        initial,
        body.enable_layer2,
        body.enable_layer3,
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
    );
    Ok(Json(ComposeStepResponse {
        session_id,
        decision,
        economics,
    }))
}

pub async fn compose_context(
    State(state): State<AppState>,
    Json(body): Json<ContextEvalRequest>,
) -> Json<ContextEvalResponse> {
    let profile_name = if body.pricing_profile.is_empty() {
        "frontier_200k_cliff"
    } else {
        &body.pricing_profile
    };
    let mut policy = state.ml_composition.engine.context_policy.clone();
    policy.pricing = profile(profile_name);
    let (action, probs) = policy.decide(&body.state);
    Json(ContextEvalResponse {
        action: action.as_str(),
        probabilities: probs,
        pricing_profile: profile_name.to_string(),
    })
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
    Ok(Json(SessionSnapshotResponse {
        session_id,
        economics,
        live_context_tokens,
    }))
}

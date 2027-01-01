mod config;
mod language;
mod layer1;
mod layer2;
mod layer3;
#[cfg(feature = "ml-onnx")]
mod onnx;
mod routes;
mod session;
mod short_session;
mod validate;

pub use validate::{
    validate_remaining_turns, validate_session_id, validate_sidecar_url, MAX_REMAINING_TURNS,
    MAX_SESSIONS, MAX_SESSION_ID_LEN, RECENT_TURN_DELTAS_CAP, RUNG_HISTORY_CAP,
    SIDECAR_RESPONSE_MAX_BYTES,
};

pub use config::{
    default_v7_config, CascadeMode, MlCompositionSettings, ModelConfig, OodGateConfig,
    PresetThresholds, StepClassifier,
};
pub use language::detect_non_english;
pub use layer1::{
    backend_for_model_dir, blend_probs, cascade_eval_lift, cascade_route, tier_to_band,
    CalibratedFallbackBackend, HttpSidecarBackend, Layer1Output, Layer1Router, MlRouterBackend,
    MlRouterSignal, RawMlOutputs, StubLogitsBackend, EFFORTS, EXEC_MODES, LEARNED_VERSION, TIERS,
};
pub use layer2::{
    context_rot_penalty, CircuitBreakerConfig, CompactionConfig, EscalationDecision,
    EscalationLadderStateMachine, Rung, StepTelemetry,
};
pub use layer3::{
    compaction_call_cost, compute_cliff_aware_cost_usd, context_rot_retention, profile,
    CliffCostInput, ContextAction, FastMultinomialClassifier, OctoHybridContextPolicy,
    PricingProfile, SessionState, STANDARD_3TIER_RATES,
};
pub use routes::{compose_context, compose_session, compose_step};
pub use session::{
    new_session_id, ComposeStepRequest, ComposeStepResponse, CompositionSession,
    MlCompositionEngine, SessionEconomics, SessionRegistry,
};
pub use short_session::{
    adjust_rung_for_tier, cache_aware_input_cost_usd, evaluate_octo_short_session_rule_v1,
    n_star_cache_break_even, rung_tier_floor, short_session_prompt_prefix_tokens,
    sticky_resolve_tier, validate_short_session_patch, CacheAwareTurnInput, CacheTtl,
    ShortSessionInputs, ShortSessionInputsPatch, ShortSessionOutcome, CACHE_READ_MULTIPLIER,
    DEFAULT_MIN_CACHE_PREFIX_TOKENS, RULE_VERSION,
};

use std::sync::Arc;

#[derive(Clone)]
pub struct MlCompositionState {
    pub engine: Arc<MlCompositionEngine>,
    pub sessions: Arc<SessionRegistry>,
}

impl MlCompositionState {
    pub fn new(settings: MlCompositionSettings) -> Result<Self, String> {
        let engine = Arc::new(MlCompositionEngine::new(settings)?);
        Ok(Self {
            engine,
            sessions: Arc::new(SessionRegistry::new()),
        })
    }
}

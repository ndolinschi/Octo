use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;

use super::config::MlCompositionSettings;
use super::layer1::{Layer1Output, Layer1Router, MlRouterSignal, EFFORTS, EXEC_MODES, TIERS};
use super::validate::{
    MAX_REMAINING_TURNS, MAX_SESSIONS, RECENT_TURN_DELTAS_CAP, RUNG_HISTORY_CAP,
};

const SESSION_IDLE_TTL: Duration = Duration::from_secs(30 * 60);
use super::layer2::{
    CircuitBreakerConfig, CompactionConfig, EscalationDecision, EscalationLadderStateMachine,
    StepTelemetry,
};
use super::layer3::{
    compaction_call_cost, compute_cliff_aware_cost_usd, profile, CliffCostInput, ContextAction,
    FastMultinomialClassifier, OctoHybridContextPolicy, SessionState, STANDARD_3TIER_RATES,
};
use super::short_session::{
    evaluate_octo_short_session_rule_v1, short_session_prompt_prefix_tokens, ShortSessionInputs,
    ShortSessionOutcome,
};
pub use super::short_session::{validate_short_session_patch, ShortSessionInputsPatch};

#[derive(Clone)]
pub struct MlCompositionEngine {
    pub layer1: Layer1Router,
    pub context_policy: OctoHybridContextPolicy,
    pub settings: MlCompositionSettings,
}

impl MlCompositionEngine {
    pub fn new(settings: MlCompositionSettings) -> Result<Self, String> {
        let layer1 = Layer1Router::from_settings(&settings)?;
        let clf = if settings.classifier_weights_path.is_empty() {
            FastMultinomialClassifier::embedded()
        } else {
            FastMultinomialClassifier::load_path(&settings.classifier_weights_path)?
        };
        let context_policy = OctoHybridContextPolicy::new(clf, profile("frontier_200k_cliff"));
        Ok(Self {
            layer1,
            context_policy,
            settings,
        })
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct SessionEconomics {
    pub cumulative_cost_usd: f64,
    pub baseline_strong_cost_usd: f64,
    pub net_savings_pct: f64,
    pub cache_hits: u32,
    pub cache_misses: u32,
    pub cliff_crossings: u32,
    pub rung_history: Vec<String>,
    pub step_count: u32,
}

#[derive(Clone, Debug, Serialize)]
pub struct ComposeStepDecision {
    pub step_idx: u32,
    pub l1_model_used: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub l1_fallback_reason: Option<String>,
    pub l1_lang_hint: &'static str,
    pub l1_tier: String,
    pub l1_effort: String,
    pub l1_exec_mode: String,
    pub probabilities: [f64; 3],
    pub context_action: ContextAction,
    pub context_tokens_before_l3: u32,
    pub context_tokens_after_l3: u32,
    pub l3_compaction_cost_usd: f64,
    pub l3_cache_invalidated: bool,
    pub rung: super::layer2::Rung,
    pub tier: u8,
    pub tier_name: String,
    pub effort: u8,
    pub use_subagent: bool,
    pub recommend_swarm: bool,
    pub escalated_from: Option<super::layer2::Rung>,
    pub escalation_reasons: Vec<String>,
    pub l2_compaction_handoff: bool,
    pub cache_miss: bool,
    pub cached_prefix_tokens: u32,
    pub uncached_input_tokens: u32,
    pub output_tokens: u32,
    pub reasoning_tokens: u32,
    pub total_input_tokens: u32,
    pub crossed_200k_cliff: bool,
    pub step_cost_usd: f64,
    pub live_context_after: u32,
    pub cache_write_enabled: bool,
    pub cache_ttl: super::short_session::CacheTtl,
    pub min_cache_prefix_tokens: u64,
    pub cache_write_multiplier: f64,
    pub n_star_cache: f64,
    pub short_session_rule: &'static str,
    pub declared_short: bool,
    pub short_1h: bool,
}

pub struct CompositionSession {
    pub id: String,
    pub enable_layer2: bool,
    pub enable_layer3: bool,
    cliff_tokens: u32,
    compact_summary_tokens: u32,
    sm: EscalationLadderStateMachine,
    tool_output_tokens: u32,
    maskable_tool_tokens: u32,
    turns_since_l3_action: u32,
    cache_hit_streak: u32,
    step_count: u32,
    recent_turn_deltas: VecDeque<u32>,
    economics: SessionEconomics,
    short_inputs: ShortSessionInputs,
    last_short_outcome: Option<ShortSessionOutcome>,
}

impl CompositionSession {
    pub fn new(id: String, settings: &MlCompositionSettings, initial_context: u32) -> Self {
        Self {
            id,
            enable_layer2: settings.enable_layer2,
            enable_layer3: settings.enable_layer3,
            cliff_tokens: settings.cliff_tokens,
            compact_summary_tokens: settings.compact_summary_tokens,
            sm: EscalationLadderStateMachine::new(
                CircuitBreakerConfig::default(),
                CompactionConfig::default(),
                initial_context,
            ),
            tool_output_tokens: (initial_context as f64 * 0.35) as u32,
            maskable_tool_tokens: 0,
            turns_since_l3_action: 0,
            cache_hit_streak: 0,
            step_count: 0,
            recent_turn_deltas: VecDeque::new(),
            economics: SessionEconomics {
                cumulative_cost_usd: 0.0,
                baseline_strong_cost_usd: 0.0,
                net_savings_pct: 0.0,
                cache_hits: 0,
                cache_misses: 0,
                cliff_crossings: 0,
                rung_history: Vec::new(),
                step_count: 0,
            },
            short_inputs: ShortSessionInputs::default(),
            last_short_outcome: None,
        }
    }

    pub fn apply_short_session_patch(
        &mut self,
        patch: &ShortSessionInputsPatch,
    ) -> Result<(), &'static str> {
        self.short_inputs.apply_patch(patch)
    }

    pub fn short_session_inputs(&self) -> &ShortSessionInputs {
        &self.short_inputs
    }

    pub fn last_short_session_outcome(&self) -> Option<ShortSessionOutcome> {
        self.last_short_outcome
    }

    pub fn economics(&self) -> &SessionEconomics {
        &self.economics
    }

    pub fn step(
        &mut self,
        engine: &MlCompositionEngine,
        input: &ComposeStepInput,
        l1: &Layer1Output,
    ) -> ComposeStepDecision {
        let tel = &input.telemetry;
        let remaining_turns_est = input.remaining_turns_est.min(MAX_REMAINING_TURNS);
        let stale_turn_ratio = input.stale_turn_ratio;
        let topic_similarity_drop = input.topic_similarity_drop;
        let upcoming_tool_tokens = input.upcoming_tool_tokens;
        let ml = l1.signal.clone();
        self.step_count = self.step_count.saturating_add(1);
        let turn_index = self.step_count;
        let prompt_prefix_tokens =
            short_session_prompt_prefix_tokens(self.sm.live_context_tokens, tel.tokens_in);
        let warm_cache = super::short_session::resolve_warm_cache_for_compose_step(
            self.cache_hit_streak,
            self.sm.active_main_tier,
            false,
        );
        let short_out = evaluate_octo_short_session_rule_v1(
            turn_index,
            prompt_prefix_tokens,
            warm_cache,
            &self.short_inputs,
        );
        self.last_short_outcome = Some(short_out);
        let ctx_before_l3 = self.sm.live_context_tokens;
        let mut l3_action = ContextAction::Keep;
        let mut l3_comp_usd = 0.0;
        let mut l3_cache_invalidated = false;
        let mut l3_force_subagent = false;

        if self.enable_layer3 {
            let delta_count = self.recent_turn_deltas.len().max(1);
            let avg_delta = self
                .recent_turn_deltas
                .iter()
                .map(|v| *v as f64)
                .sum::<f64>()
                / delta_count as f64;
            let avg_delta = avg_delta.max(3_500.0) as u32;
            let cur_tier = self.sm.active_main_tier.unwrap_or(ml.tier);
            let (cur_in_r, cur_out_r) = STANDARD_3TIER_RATES[cur_tier.min(2) as usize];
            let dyn_profile = super::layer3::PricingProfile {
                name: format!("tier_{cur_tier}_200k_cliff"),
                p_in: cur_in_r,
                p_out: cur_out_r,
                alpha: 0.10,
                beta: 1.25,
                c_cliff: self.cliff_tokens,
                cliff_in_mult: 2.0,
                cliff_out_mult: 1.5,
                subagent_p_in: STANDARD_3TIER_RATES[0].0,
                subagent_p_out: STANDARD_3TIER_RATES[0].1,
                static_sys_tokens: 4_000,
            };
            let mut policy = engine.context_policy.clone();
            policy.pricing = dyn_profile;
            let state = SessionState {
                context_tokens: ctx_before_l3,
                tool_output_tokens: self.tool_output_tokens.min(ctx_before_l3),
                maskable_tool_tokens: self
                    .maskable_tool_tokens
                    .min(self.tool_output_tokens)
                    .min(ctx_before_l3),
                stale_turn_ratio,
                topic_similarity_drop,
                estimated_remaining_turns: remaining_turns_est.max(1),
                cache_hit_streak: self.cache_hit_streak,
                upcoming_tool_tokens,
                avg_new_tokens_per_turn: avg_delta,
                avg_out_tokens_per_turn: tel.tokens_out.max(500),
                turns_since_last_action: self.turns_since_l3_action,
                cache_ttl: self.short_inputs.cache_ttl,
                min_cache_prefix_tokens: self.short_inputs.min_cache_prefix_tokens,
                declared_short_task: self.short_inputs.declared_short_task,
                expected_turns_hint: self.short_inputs.expected_turns_hint,
                turn_index,
            };
            let (action, _) = policy.decide(&state);
            l3_action = action;
            if l3_action == ContextAction::Keep
                && ctx_before_l3.saturating_add(tel.tokens_in)
                    > (self.cliff_tokens as f64 * 0.95) as u32
            {
                l3_action = ContextAction::CompactSummarize;
            }
            match l3_action {
                ContextAction::MaskOldToolOutputs if self.maskable_tool_tokens > 0 => {
                    let stripped = self
                        .maskable_tool_tokens
                        .min(ctx_before_l3.saturating_sub(8_000));
                    self.sm.live_context_tokens = ctx_before_l3.saturating_sub(stripped).max(8_000);
                    self.tool_output_tokens = self.tool_output_tokens.saturating_sub(stripped);
                    self.maskable_tool_tokens = 0;
                    l3_cache_invalidated = true;
                    self.turns_since_l3_action = 0;
                    self.cache_hit_streak = 0;
                }
                ContextAction::CompactSummarize => {
                    let (cost, c_new) = compaction_call_cost(
                        ctx_before_l3,
                        &policy.pricing,
                        true,
                        self.compact_summary_tokens,
                    );
                    l3_comp_usd = cost;
                    self.sm.live_context_tokens = c_new;
                    self.tool_output_tokens = (c_new as f64 * 0.15) as u32;
                    self.maskable_tool_tokens = 0;
                    l3_cache_invalidated = true;
                    self.turns_since_l3_action = 0;
                    self.cache_hit_streak = 0;
                }
                ContextAction::DropStaleReset => {
                    self.sm.live_context_tokens = 2_500;
                    self.tool_output_tokens = 400;
                    self.maskable_tool_tokens = 0;
                    l3_cache_invalidated = true;
                    self.turns_since_l3_action = 0;
                    self.cache_hit_streak = 0;
                }
                ContextAction::BranchFreshSubagent => {
                    if ml.tier == 0 || ml.exec_mode == 1 {
                        l3_force_subagent = true;
                        self.turns_since_l3_action = 0;
                    } else {
                        l3_action = ContextAction::Keep;
                        self.turns_since_l3_action = self.turns_since_l3_action.saturating_add(1);
                    }
                }
                ContextAction::Keep => {
                    self.turns_since_l3_action = self.turns_since_l3_action.saturating_add(1);
                }
                _ => {}
            }
        }
        let ctx_after_l3 = self.sm.live_context_tokens;

        let ml_for_l2 = if l3_force_subagent && ml.exec_mode != 1 {
            MlRouterSignal {
                tier: 0,
                effort: ml.effort,
                exec_mode: 1,
                p_low: ml.p_low,
                p_mid: ml.p_mid,
                p_high: ml.p_high,
            }
        } else {
            ml.clone()
        };

        let dec = if self.enable_layer2 {
            self.sm.step(tel, &ml_for_l2, Some(&short_out))
        } else {
            passthrough_l2(tel, &ml)
        };

        let mut cached_pref = dec.cached_prefix_tokens;
        let mut uncached_in = dec.uncached_input_tokens;
        let mut cache_miss = dec.cache_miss;
        if l3_cache_invalidated && !dec.use_subagent && !dec.cache_miss {
            uncached_in = ctx_after_l3.saturating_add(tel.tokens_in);
            cached_pref = 0;
            cache_miss = true;
        }

        let warm_for_cost = !cache_miss && cached_pref > 0;
        let cliff =
            |tier: u8, cached: u32, uncached: u32, out: u32, reasoning: u32| CliffCostInput {
                tier,
                cached_prefix_tokens: cached,
                uncached_input_tokens: uncached,
                output_tokens: out,
                reasoning_tokens: reasoning,
                cliff_tokens: self.cliff_tokens,
                cache_read_mult: 0.10,
                cliff_in_mult: 2.0,
                cliff_out_mult: 1.5,
                cache_write_enabled: short_out.cache_write_enabled,
                cache_write_multiplier: short_out.cache_write_multiplier,
                warm_cache: warm_for_cost,
            };
        let (main_usd, crossed_cliff) = compute_cliff_aware_cost_usd(&cliff(
            dec.tier,
            cached_pref,
            uncached_in,
            dec.output_tokens,
            dec.reasoning_tokens,
        ));
        let mut l2_comp_usd = 0.0;
        if dec.compaction_triggered {
            let (c_usd, _) = compute_cliff_aware_cost_usd(&cliff(
                dec.compaction_summarizer_tier,
                dec.compaction_cost_tokens_cached,
                dec.compaction_cost_tokens_uncached,
                dec.compaction_cost_tokens_out,
                0,
            ));
            l2_comp_usd = c_usd;
            self.tool_output_tokens = (dec.live_context_after as f64 * 0.20) as u32;
            self.maskable_tool_tokens = 0;
            self.turns_since_l3_action = 0;
        }
        let total_step_usd = main_usd + l2_comp_usd + l3_comp_usd;

        let baseline = compute_cliff_aware_cost_usd(&cliff(
            2,
            cached_pref,
            uncached_in,
            dec.output_tokens,
            dec.reasoning_tokens,
        ))
        .0;

        if !dec.use_subagent {
            let added_tool = (tel.tokens_in as f64 * 0.78) as u32;
            self.maskable_tool_tokens = self
                .maskable_tool_tokens
                .saturating_add((self.tool_output_tokens as f64 * 0.30) as u32);
            self.tool_output_tokens = self
                .tool_output_tokens
                .saturating_add(added_tool)
                .min(dec.live_context_after);
            self.maskable_tool_tokens = self
                .maskable_tool_tokens
                .min((self.tool_output_tokens as f64 * 0.80) as u32);
            self.recent_turn_deltas
                .push_back(tel.tokens_in.saturating_add(tel.tokens_out));
            while self.recent_turn_deltas.len() > RECENT_TURN_DELTAS_CAP {
                self.recent_turn_deltas.pop_front();
            }
            if !cache_miss {
                self.cache_hit_streak = self.cache_hit_streak.saturating_add(1);
                self.economics.cache_hits = self.economics.cache_hits.saturating_add(1);
            } else {
                self.cache_hit_streak = 0;
                self.economics.cache_misses = self.economics.cache_misses.saturating_add(1);
            }
        }
        self.economics.step_count = self.step_count;
        self.economics.cumulative_cost_usd += total_step_usd;
        self.economics.baseline_strong_cost_usd += baseline;
        if self.economics.baseline_strong_cost_usd > 0.0 {
            self.economics.net_savings_pct = (1.0
                - self.economics.cumulative_cost_usd / self.economics.baseline_strong_cost_usd)
                * 100.0;
        }
        if crossed_cliff {
            self.economics.cliff_crossings = self.economics.cliff_crossings.saturating_add(1);
        }
        self.economics.rung_history.push(format!("{:?}", dec.rung));
        if self.economics.rung_history.len() > RUNG_HISTORY_CAP {
            let overflow = self.economics.rung_history.len() - RUNG_HISTORY_CAP;
            self.economics.rung_history.drain(0..overflow);
        }

        ComposeStepDecision {
            step_idx: tel.step_idx,
            l1_model_used: l1.model_used.clone(),
            l1_fallback_reason: l1.fallback_reason.clone(),
            l1_lang_hint: l1.lang_hint,
            l1_tier: TIERS[ml.tier.min(2) as usize].to_string(),
            l1_effort: EFFORTS[ml.effort.min(2) as usize].to_string(),
            l1_exec_mode: EXEC_MODES[ml.exec_mode.min(2) as usize].to_string(),
            probabilities: l1.probabilities,
            context_action: l3_action,
            context_tokens_before_l3: ctx_before_l3,
            context_tokens_after_l3: ctx_after_l3,
            l3_compaction_cost_usd: l3_comp_usd,
            l3_cache_invalidated,
            rung: dec.rung,
            tier: dec.tier,
            tier_name: TIERS[dec.tier.min(2) as usize].to_string(),
            effort: dec.effort,
            use_subagent: dec.use_subagent,
            recommend_swarm: dec.recommend_swarm,
            escalated_from: dec.escalated_from,
            escalation_reasons: dec.escalation_reasons.clone(),
            l2_compaction_handoff: dec.compaction_triggered,
            cache_miss,
            cached_prefix_tokens: cached_pref,
            uncached_input_tokens: uncached_in,
            output_tokens: dec.output_tokens,
            reasoning_tokens: dec.reasoning_tokens,
            total_input_tokens: cached_pref.saturating_add(uncached_in),
            crossed_200k_cliff: crossed_cliff,
            step_cost_usd: total_step_usd,
            live_context_after: dec.live_context_after,
            cache_write_enabled: short_out.cache_write_enabled,
            cache_ttl: short_out.cache_ttl,
            min_cache_prefix_tokens: short_out.min_cache_prefix_tokens,
            cache_write_multiplier: short_out.cache_write_multiplier,
            n_star_cache: short_out.n_star_cache,
            short_session_rule: short_out.rule_version,
            declared_short: short_out.declared_short,
            short_1h: short_out.short_1h,
        }
    }
}

fn passthrough_l2(tel: &StepTelemetry, ml: &MlRouterSignal) -> EscalationDecision {
    let tier = ml.tier;
    let effort = ml.effort;
    EscalationDecision {
        step_idx: tel.step_idx,
        rung: super::layer2::Rung::LowLow,
        tier,
        effort,
        use_subagent: ml.exec_mode == 1,
        recommend_swarm: ml.exec_mode == 2,
        escalated_from: None,
        escalation_reasons: Vec::new(),
        is_weak_to_strong_jump: false,
        compaction_triggered: false,
        compacted_from_tokens: 0,
        compacted_to_tokens: 0,
        cache_miss: false,
        live_context_before: tel.tokens_in,
        live_context_after: tel.tokens_in.saturating_add(tel.tokens_out),
        cached_prefix_tokens: 0,
        uncached_input_tokens: tel.tokens_in,
        output_tokens: tel.tokens_out,
        reasoning_tokens: 0,
        compaction_cost_tokens_cached: 0,
        compaction_cost_tokens_uncached: 0,
        compaction_cost_tokens_out: 0,
        compaction_summarizer_tier: 0,
    }
}

struct SessionEntry {
    session: CompositionSession,
    last_access: Instant,
}

pub struct SessionRegistry {
    inner: RwLock<HashMap<String, SessionEntry>>,
}

impl Default for SessionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(HashMap::new()),
        }
    }

    fn evict_idle_and_lru(map: &mut HashMap<String, SessionEntry>) {
        let now = Instant::now();
        map.retain(|_, entry| now.duration_since(entry.last_access) < SESSION_IDLE_TTL);
        while map.len() >= MAX_SESSIONS {
            let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, entry)| entry.last_access)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            map.remove(&oldest_key);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn with_session<F, R>(
        &self,
        session_id: &str,
        settings: &MlCompositionSettings,
        initial_context: u32,
        enable_layer2: Option<bool>,
        enable_layer3: Option<bool>,
        short_patch: Option<ShortSessionInputsPatch>,
        f: F,
    ) -> Result<R, &'static str>
    where
        F: FnOnce(&mut CompositionSession) -> R,
    {
        let mut guard = self.inner.write().await;
        if !guard.contains_key(session_id) {
            Self::evict_idle_and_lru(&mut guard);
        }
        let entry = guard
            .entry(session_id.to_string())
            .or_insert_with(|| SessionEntry {
                session: CompositionSession::new(session_id.to_string(), settings, initial_context),
                last_access: Instant::now(),
            });
        entry.last_access = Instant::now();
        if let Some(v) = enable_layer2 {
            entry.session.enable_layer2 = v;
        }
        if let Some(v) = enable_layer3 {
            entry.session.enable_layer3 = v;
        }
        if let Some(patch) = short_patch {
            entry.session.apply_short_session_patch(&patch)?;
        }
        Ok(f(&mut entry.session))
    }

    pub async fn session_count(&self) -> usize {
        self.inner.read().await.len()
    }

    pub async fn snapshot(&self, session_id: &str) -> Option<(SessionEconomics, u32)> {
        let guard = self.inner.read().await;
        let entry = guard.get(session_id)?;
        if entry.last_access.elapsed() >= SESSION_IDLE_TTL {
            return None;
        }
        Some((
            entry.session.economics.clone(),
            entry.session.sm.live_context_tokens,
        ))
    }

    pub async fn last_short_outcome(&self, session_id: &str) -> Option<ShortSessionOutcome> {
        let guard = self.inner.read().await;
        guard
            .get(session_id)
            .and_then(|entry| entry.session.last_short_outcome)
    }
}

pub fn new_session_id() -> String {
    format!("compose-{}", uuid::Uuid::new_v4())
}

#[derive(Clone, Debug)]
pub struct ComposeStepInput {
    pub prompt: String,
    pub telemetry: StepTelemetry,
    pub remaining_turns_est: u32,
    pub stale_turn_ratio: f64,
    pub topic_similarity_drop: f64,
    pub upcoming_tool_tokens: u32,
}

#[derive(Debug, Deserialize)]
pub struct ComposeStepRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub telemetry: StepTelemetry,
    #[serde(default = "default_remaining")]
    pub remaining_turns_est: u32,
    #[serde(default)]
    pub stale_turn_ratio: f64,
    #[serde(default)]
    pub topic_similarity_drop: f64,
    #[serde(default)]
    pub upcoming_tool_tokens: u32,
    #[serde(default)]
    pub initial_context_tokens: u32,
    #[serde(default)]
    pub enable_layer2: Option<bool>,
    #[serde(default)]
    pub enable_layer3: Option<bool>,
    #[serde(default)]
    pub cache_ttl: Option<String>,
    #[serde(default)]
    pub min_cache_prefix_tokens: Option<u64>,
    #[serde(default)]
    pub declared_short_task: Option<bool>,
    #[serde(default)]
    pub expected_turns_hint: Option<u32>,
}

fn default_remaining() -> u32 {
    12
}

pub fn short_session_patch_from_request(req: &ComposeStepRequest) -> ShortSessionInputsPatch {
    ShortSessionInputsPatch {
        cache_ttl: req.cache_ttl.clone(),
        min_cache_prefix_tokens: req.min_cache_prefix_tokens,
        declared_short_task: req.declared_short_task,
        expected_turns_hint: req.expected_turns_hint,
    }
}

pub fn short_inputs_from_session_state(state: &super::layer3::SessionState) -> ShortSessionInputs {
    ShortSessionInputs {
        cache_ttl: state.cache_ttl,
        min_cache_prefix_tokens: state.min_cache_prefix_tokens,
        declared_short_task: state.declared_short_task,
        expected_turns_hint: state.expected_turns_hint,
    }
}

pub fn short_session_patch_from_context(req: &ContextEvalRequest) -> ShortSessionInputsPatch {
    ShortSessionInputsPatch {
        cache_ttl: req.cache_ttl.clone(),
        min_cache_prefix_tokens: req.min_cache_prefix_tokens,
        declared_short_task: req.declared_short_task,
        expected_turns_hint: req.expected_turns_hint,
    }
}

pub fn short_inputs_from_context_request(
    req: &ContextEvalRequest,
) -> Result<ShortSessionInputs, &'static str> {
    let patch = short_session_patch_from_context(req);
    validate_short_session_patch(&patch)?;
    let mut inputs = short_inputs_from_session_state(&req.state);
    inputs.apply_patch(&patch)?;
    Ok(inputs)
}

#[derive(Debug, Deserialize)]
pub struct ContextEvalRequest {
    #[serde(default)]
    pub pricing_profile: String,
    #[serde(default)]
    pub state: SessionState,
    #[serde(default)]
    pub cache_ttl: Option<String>,
    #[serde(default)]
    pub min_cache_prefix_tokens: Option<u64>,
    #[serde(default)]
    pub declared_short_task: Option<bool>,
    #[serde(default)]
    pub expected_turns_hint: Option<u32>,
    #[serde(default)]
    pub turn_index: Option<u32>,
    #[serde(default)]
    pub warm_cache: Option<bool>,
    #[serde(default)]
    pub next_step_tokens_in: Option<u32>,
}

#[derive(Debug, Serialize)]
pub struct ComposeStepResponse {
    pub session_id: String,
    pub decision: ComposeStepDecision,
    pub economics: SessionEconomics,
}

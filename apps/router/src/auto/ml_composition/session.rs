use std::collections::HashMap;
use std::sync::RwLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::config::MlCompositionSettings;
use super::layer1::{Layer1Router, MlRouterSignal, EFFORTS, EXEC_MODES, TIERS};
use super::layer2::{
    CircuitBreakerConfig, CompactionConfig, EscalationDecision, EscalationLadderStateMachine,
    StepTelemetry,
};
use super::layer3::{
    compaction_call_cost, compute_cliff_aware_cost_usd, profile, CliffCostInput, ContextAction,
    FastMultinomialClassifier, OctoHybridContextPolicy, SessionState, STANDARD_3TIER_RATES,
};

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
    recent_turn_deltas: Vec<u32>,
    economics: SessionEconomics,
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
            recent_turn_deltas: Vec::new(),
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
        }
    }

    pub fn economics(&self) -> &SessionEconomics {
        &self.economics
    }

    pub fn step(
        &mut self,
        engine: &MlCompositionEngine,
        input: &ComposeStepInput,
    ) -> ComposeStepDecision {
        let prompt = &input.prompt;
        let tel = &input.telemetry;
        let remaining_turns_est = input.remaining_turns_est;
        let stale_turn_ratio = input.stale_turn_ratio;
        let topic_similarity_drop = input.topic_similarity_drop;
        let upcoming_tool_tokens = input.upcoming_tool_tokens;
        let l1 = engine.layer1.route(prompt);
        let ml = l1.signal.clone();
        let ctx_before_l3 = self.sm.live_context_tokens;
        let mut l3_action = ContextAction::Keep;
        let mut l3_comp_usd = 0.0;
        let mut l3_cache_invalidated = false;
        let mut l3_force_subagent = false;

        if self.enable_layer3 {
            let avg_delta = self
                .recent_turn_deltas
                .iter()
                .rev()
                .take(5)
                .map(|v| *v as f64)
                .sum::<f64>()
                / self.recent_turn_deltas.len().max(1) as f64;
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
            };
            let (action, _) = policy.decide(&state);
            l3_action = action;
            if l3_action == ContextAction::Keep
                && ctx_before_l3 + tel.tokens_in > (self.cliff_tokens as f64 * 0.95) as u32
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
                        self.turns_since_l3_action += 1;
                    }
                }
                ContextAction::Keep => self.turns_since_l3_action += 1,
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
            self.sm.step(tel, &ml_for_l2)
        } else {
            passthrough_l2(tel, &ml)
        };

        let mut cached_pref = dec.cached_prefix_tokens;
        let mut uncached_in = dec.uncached_input_tokens;
        let mut cache_miss = dec.cache_miss;
        if l3_cache_invalidated && !dec.use_subagent && !dec.cache_miss {
            uncached_in = ctx_after_l3 + tel.tokens_in;
            cached_pref = 0;
            cache_miss = true;
        }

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
            self.maskable_tool_tokens += (self.tool_output_tokens as f64 * 0.30) as u32;
            self.tool_output_tokens =
                (self.tool_output_tokens + added_tool).min(dec.live_context_after);
            self.maskable_tool_tokens = self
                .maskable_tool_tokens
                .min((self.tool_output_tokens as f64 * 0.80) as u32);
            self.recent_turn_deltas.push(tel.tokens_in + tel.tokens_out);
            if !cache_miss {
                self.cache_hit_streak += 1;
                self.economics.cache_hits += 1;
            } else {
                self.cache_hit_streak = 0;
                self.economics.cache_misses += 1;
            }
        }
        self.step_count += 1;
        self.economics.step_count = self.step_count;
        self.economics.cumulative_cost_usd += total_step_usd;
        self.economics.baseline_strong_cost_usd += baseline;
        if self.economics.baseline_strong_cost_usd > 0.0 {
            self.economics.net_savings_pct = (1.0
                - self.economics.cumulative_cost_usd / self.economics.baseline_strong_cost_usd)
                * 100.0;
        }
        if crossed_cliff {
            self.economics.cliff_crossings += 1;
        }
        self.economics.rung_history.push(format!("{:?}", dec.rung));

        ComposeStepDecision {
            step_idx: tel.step_idx,
            l1_model_used: l1.model_used,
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
            total_input_tokens: cached_pref + uncached_in,
            crossed_200k_cliff: crossed_cliff,
            step_cost_usd: total_step_usd,
            live_context_after: dec.live_context_after,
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
        live_context_after: tel.tokens_in + tel.tokens_out,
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

#[derive(Default)]
pub struct SessionRegistry {
    inner: RwLock<HashMap<String, CompositionSession>>,
}

impl SessionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_session<F, R>(
        &self,
        session_id: &str,
        settings: &MlCompositionSettings,
        initial_context: u32,
        enable_layer2: Option<bool>,
        enable_layer3: Option<bool>,
        f: F,
    ) -> R
    where
        F: FnOnce(&mut CompositionSession) -> R,
    {
        let mut guard = self.inner.write().expect("session registry lock");
        let session = guard.entry(session_id.to_string()).or_insert_with(|| {
            CompositionSession::new(session_id.to_string(), settings, initial_context)
        });
        if let Some(v) = enable_layer2 {
            session.enable_layer2 = v;
        }
        if let Some(v) = enable_layer3 {
            session.enable_layer3 = v;
        }
        f(session)
    }

    pub fn economics_snapshot(&self, session_id: &str) -> Option<SessionEconomics> {
        let guard = self.inner.read().ok()?;
        guard.get(session_id).map(|s| s.economics.clone())
    }

    pub fn live_context(&self, session_id: &str) -> Option<u32> {
        let guard = self.inner.read().ok()?;
        guard.get(session_id).map(|s| s.sm.live_context_tokens)
    }
}

pub fn new_session_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("compose-{nanos}")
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
}

fn default_remaining() -> u32 {
    12
}

#[derive(Debug, Deserialize)]
pub struct ContextEvalRequest {
    #[serde(default)]
    pub pricing_profile: String,
    #[serde(default)]
    pub state: SessionState,
}

#[derive(Debug, Serialize)]
pub struct ComposeStepResponse {
    pub session_id: String,
    pub decision: ComposeStepDecision,
    pub economics: SessionEconomics,
}

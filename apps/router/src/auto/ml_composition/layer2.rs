use serde::{Deserialize, Serialize};

use super::layer1::MlRouterSignal;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(u8)]
pub enum Rung {
    LowLow = 0,
    LowMed = 1,
    LowHigh = 2,
    StrongMed = 3,
    FrontierHigh = 4,
}

impl Rung {
    pub fn spec(self) -> (u8, u8, &'static str) {
        match self {
            Self::LowLow => (0, 0, "low+low"),
            Self::LowMed => (0, 1, "low+med"),
            Self::LowHigh => (0, 2, "low+high"),
            Self::StrongMed => (1, 1, "strong+med"),
            Self::FrontierHigh => (2, 2, "frontier+high"),
        }
    }

    pub fn from_raw(v: u8) -> Self {
        match v {
            0 => Self::LowLow,
            1 => Self::LowMed,
            2 => Self::LowHigh,
            3 => Self::StrongMed,
            _ => Self::FrontierHigh,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct CircuitBreakerConfig {
    pub consec_fail_to_strong: u32,
    pub consec_fail_to_frontier: u32,
    pub consec_fail_on_strong_to_frontier: u32,
    pub weak_reasoning_burn_tokens: u32,
    pub weak_burn_min_failures: u32,
    pub weak_burn_min_no_progress: u32,
    pub services_to_strong: u32,
    pub services_to_frontier: u32,
    pub files_to_strong: u32,
    pub files_to_frontier: u32,
    pub tool_thrash_to_strong: u32,
    pub tool_thrash_to_frontier: u32,
    pub p_mid_to_strong: f64,
    pub p_mid_to_frontier: f64,
    pub enable_circuit_breakers: bool,
    pub enable_subagent_offload: bool,
    pub enable_compaction_handoff: bool,
}

impl Default for CircuitBreakerConfig {
    fn default() -> Self {
        Self {
            consec_fail_to_strong: 2,
            consec_fail_to_frontier: 4,
            consec_fail_on_strong_to_frontier: 2,
            weak_reasoning_burn_tokens: 6000,
            weak_burn_min_failures: 1,
            weak_burn_min_no_progress: 3,
            services_to_strong: 2,
            services_to_frontier: 3,
            files_to_strong: 6,
            files_to_frontier: 10,
            tool_thrash_to_strong: 4,
            tool_thrash_to_frontier: 6,
            p_mid_to_strong: 0.72,
            p_mid_to_frontier: 0.58,
            enable_circuit_breakers: true,
            enable_subagent_offload: true,
            enable_compaction_handoff: true,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct CompactionConfig {
    pub handoff_threshold_tokens: u32,
    pub handoff_brief_tokens: u32,
    pub summary_prompt_tokens: u32,
    pub subagent_fresh_input_cap: u32,
    pub subagent_summary_return: u32,
    pub context_rot_start_tokens: u32,
    pub context_rot_ceiling_tokens: u32,
    pub context_rot_max_penalty: f64,
}

impl Default for CompactionConfig {
    fn default() -> Self {
        Self {
            handoff_threshold_tokens: 30_000,
            handoff_brief_tokens: 2_200,
            summary_prompt_tokens: 500,
            subagent_fresh_input_cap: 2_500,
            subagent_summary_return: 250,
            context_rot_start_tokens: 80_000,
            context_rot_ceiling_tokens: 300_000,
            context_rot_max_penalty: 0.14,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct StepTelemetry {
    pub step_idx: u32,
    pub tokens_in: u32,
    pub tokens_out: u32,
    pub files_touched_count: u32,
    pub services_touched_count: u32,
    pub consecutive_test_failures: u32,
    pub tool_calls_without_progress: u32,
    pub reasoning_tokens_by_rung: [u32; 5],
}

#[derive(Clone, Debug, Serialize)]
pub struct EscalationDecision {
    pub step_idx: u32,
    pub rung: Rung,
    pub tier: u8,
    pub effort: u8,
    pub use_subagent: bool,
    pub recommend_swarm: bool,
    pub escalated_from: Option<Rung>,
    pub escalation_reasons: Vec<String>,
    pub is_weak_to_strong_jump: bool,
    pub compaction_triggered: bool,
    pub compacted_from_tokens: u32,
    pub compacted_to_tokens: u32,
    pub cache_miss: bool,
    pub live_context_before: u32,
    pub live_context_after: u32,
    pub cached_prefix_tokens: u32,
    pub uncached_input_tokens: u32,
    pub output_tokens: u32,
    pub reasoning_tokens: u32,
    pub compaction_cost_tokens_cached: u32,
    pub compaction_cost_tokens_uncached: u32,
    pub compaction_cost_tokens_out: u32,
    pub compaction_summarizer_tier: u8,
}

pub fn context_rot_penalty(
    live_context_tokens: u32,
    sensitivity: f64,
    cfg: &CompactionConfig,
) -> f64 {
    if live_context_tokens <= cfg.context_rot_start_tokens || sensitivity <= 0.0 {
        return 0.0;
    }
    let frac = ((live_context_tokens.saturating_sub(cfg.context_rot_start_tokens)) as f64
        / (cfg
            .context_rot_ceiling_tokens
            .saturating_sub(cfg.context_rot_start_tokens))
        .max(1) as f64)
        .min(1.0);
    cfg.context_rot_max_penalty * sensitivity * frac
}

pub struct EscalationLadderStateMachine {
    pub cb: CircuitBreakerConfig,
    pub comp: CompactionConfig,
    pub current_rung: Rung,
    pub active_main_tier: Option<u8>,
    pub live_context_tokens: u32,
    weak_reasoning_burn_no_progress: u32,
    failures_since_strong: u32,
}

impl EscalationLadderStateMachine {
    pub fn new(
        cb_cfg: CircuitBreakerConfig,
        comp_cfg: CompactionConfig,
        initial_context_tokens: u32,
    ) -> Self {
        Self {
            cb: cb_cfg,
            comp: comp_cfg,
            current_rung: Rung::LowLow,
            active_main_tier: None,
            live_context_tokens: initial_context_tokens,
            weak_reasoning_burn_no_progress: 0,
            failures_since_strong: 0,
        }
    }

    fn propose_rung(&self, tel: &StepTelemetry, ml: &MlRouterSignal) -> (Rung, Vec<String>) {
        let mut proposed = self.current_rung;
        let mut reasons = Vec::new();
        if ml.tier == 2 {
            if ml.p_mid < self.cb.p_mid_to_frontier {
                if proposed < Rung::FrontierHigh {
                    proposed = Rung::FrontierHigh;
                    reasons.push("ml_tier_high_low_pmid".to_string());
                }
            } else if proposed < Rung::StrongMed {
                proposed = Rung::StrongMed;
                reasons.push("ml_tier_high".to_string());
            }
        } else if ml.effort == 2 || ml.p_mid < self.cb.p_mid_to_strong {
            if proposed < Rung::StrongMed {
                proposed = Rung::StrongMed;
                reasons.push("ml_high_effort_or_low_pmid".to_string());
            }
        } else if ml.tier == 1 {
            if ml.effort >= 1 && proposed < Rung::LowMed {
                proposed = Rung::LowMed;
                reasons.push("ml_mid_step_to_low_med".to_string());
            } else if ml.effort >= 1
                && tel.consecutive_test_failures >= 1
                && proposed < Rung::LowHigh
            {
                proposed = Rung::LowHigh;
                reasons.push("ml_mid_plus_single_fail_to_low_high".to_string());
            }
        }
        if self.cb.enable_circuit_breakers {
            if tel.consecutive_test_failures >= self.cb.consec_fail_to_frontier {
                if proposed < Rung::FrontierHigh {
                    proposed = Rung::FrontierHigh;
                    reasons.push(format!(
                        "cb_consec_fail>={}",
                        self.cb.consec_fail_to_frontier
                    ));
                }
            } else if tel.consecutive_test_failures >= self.cb.consec_fail_to_strong {
                if proposed < Rung::StrongMed {
                    proposed = Rung::StrongMed;
                    reasons.push(format!("cb_consec_fail>={}", self.cb.consec_fail_to_strong));
                } else if self.current_rung == Rung::StrongMed
                    && self.failures_since_strong >= self.cb.consec_fail_on_strong_to_frontier
                    && proposed < Rung::FrontierHigh
                {
                    proposed = Rung::FrontierHigh;
                    reasons.push("cb_strong_still_failing".to_string());
                }
            }
            if self.current_rung <= Rung::LowHigh
                && self.weak_reasoning_burn_no_progress >= self.cb.weak_reasoning_burn_tokens
                && (tel.consecutive_test_failures >= self.cb.weak_burn_min_failures
                    || tel.tool_calls_without_progress >= self.cb.weak_burn_min_no_progress)
                && proposed < Rung::StrongMed
            {
                proposed = Rung::StrongMed;
                reasons.push("cb_weak_reasoning_burn".to_string());
            }
            if tel.services_touched_count >= self.cb.services_to_frontier
                && proposed < Rung::FrontierHigh
            {
                proposed = Rung::FrontierHigh;
                reasons.push(format!("cb_services>={}", self.cb.services_to_frontier));
            } else if tel.services_touched_count >= self.cb.services_to_strong
                && proposed < Rung::StrongMed
            {
                proposed = Rung::StrongMed;
                reasons.push(format!("cb_services>={}", self.cb.services_to_strong));
            }
            if tel.files_touched_count >= self.cb.files_to_frontier && proposed < Rung::FrontierHigh
            {
                proposed = Rung::FrontierHigh;
                reasons.push(format!("cb_files>={}", self.cb.files_to_frontier));
            } else if tel.files_touched_count >= self.cb.files_to_strong
                && proposed < Rung::StrongMed
            {
                proposed = Rung::StrongMed;
                reasons.push(format!("cb_files>={}", self.cb.files_to_strong));
            }
            if tel.tool_calls_without_progress >= self.cb.tool_thrash_to_frontier
                && proposed < Rung::FrontierHigh
            {
                proposed = Rung::FrontierHigh;
                reasons.push(format!(
                    "cb_tool_thrash>={}",
                    self.cb.tool_thrash_to_frontier
                ));
            } else if tel.tool_calls_without_progress >= self.cb.tool_thrash_to_strong
                && proposed < Rung::StrongMed
            {
                proposed = Rung::StrongMed;
                reasons.push(format!("cb_tool_thrash>={}", self.cb.tool_thrash_to_strong));
            }
        }
        if proposed < self.current_rung {
            proposed = self.current_rung;
        }
        (proposed, reasons)
    }

    pub fn step(
        &mut self,
        tel: &StepTelemetry,
        ml: &MlRouterSignal,
        short: Option<&super::short_session::ShortSessionOutcome>,
    ) -> EscalationDecision {
        let ctx_before = self.live_context_tokens;
        let recommend_swarm = ml.exec_mode == 2;
        if self.cb.enable_subagent_offload && ml.exec_mode == 1 && ml.tier == 0 {
            let (sub_tier, sub_eff, _) = Rung::LowLow.spec();
            let fresh_in = tel.tokens_in.min(self.comp.subagent_fresh_input_cap);
            let sub_reas = tel.reasoning_tokens_by_rung[0];
            self.live_context_tokens = ctx_before.saturating_add(self.comp.subagent_summary_return);
            let dec = EscalationDecision {
                step_idx: tel.step_idx,
                rung: Rung::LowLow,
                tier: sub_tier,
                effort: sub_eff,
                use_subagent: true,
                recommend_swarm,
                escalated_from: None,
                escalation_reasons: Vec::new(),
                is_weak_to_strong_jump: false,
                compaction_triggered: false,
                compacted_from_tokens: 0,
                compacted_to_tokens: 0,
                cache_miss: false,
                live_context_before: ctx_before,
                live_context_after: self.live_context_tokens,
                cached_prefix_tokens: 0,
                uncached_input_tokens: fresh_in,
                output_tokens: tel
                    .tokens_out
                    .saturating_add(self.comp.subagent_summary_return),
                reasoning_tokens: sub_reas,
                compaction_cost_tokens_cached: 0,
                compaction_cost_tokens_uncached: 0,
                compaction_cost_tokens_out: 0,
                compaction_summarizer_tier: 0,
            };
            return dec;
        }
        let prev_rung = self.current_rung;
        let (mut new_rung, reasons) = self.propose_rung(tel, ml);
        let (proposed_tier, _, _) = new_rung.spec();
        if let Some(out) = short {
            let sticky = super::short_session::sticky_resolve_tier(
                ml.tier,
                self.active_main_tier,
                proposed_tier,
                out,
            );
            new_rung = super::short_session::adjust_rung_for_tier(sticky, new_rung);
        }
        let (new_tier, new_eff, _) = new_rung.spec();
        let escalated_from = (new_rung > prev_rung).then_some(prev_rung);
        let is_weak_to_strong = prev_rung <= Rung::LowHigh && new_rung >= Rung::StrongMed;
        let tier_changed = self.active_main_tier.is_some_and(|t| t != new_tier);
        let mut compaction_triggered = false;
        let mut compacted_from = 0;
        let mut compacted_to = 0;
        let mut comp_cached = 0;
        let mut comp_uncached = 0;
        let mut comp_out = 0;
        let mut comp_tier = 0u8;
        let (cache_miss, cached_prefix, uncached_in, ctx_after) = if tier_changed
            && self.cb.enable_compaction_handoff
            && ctx_before > self.comp.handoff_threshold_tokens
        {
            compaction_triggered = true;
            compacted_from = ctx_before;
            compacted_to = self.comp.handoff_brief_tokens;
            comp_tier = self.active_main_tier.unwrap_or(0);
            comp_cached = ctx_before;
            comp_uncached = self.comp.summary_prompt_tokens;
            comp_out = self.comp.handoff_brief_tokens;
            let uncached_in = compacted_to.saturating_add(tel.tokens_in);
            let ctx_after = uncached_in.saturating_add(tel.tokens_out);
            (true, 0, uncached_in, ctx_after)
        } else if tier_changed {
            let uncached_in = ctx_before.saturating_add(tel.tokens_in);
            (
                true,
                0,
                uncached_in,
                uncached_in.saturating_add(tel.tokens_out),
            )
        } else if self.active_main_tier.is_none() {
            let uncached_in = ctx_before.saturating_add(tel.tokens_in);
            (
                false,
                0,
                uncached_in,
                ctx_before
                    .saturating_add(tel.tokens_in)
                    .saturating_add(tel.tokens_out),
            )
        } else {
            let cached_prefix = ctx_before;
            let uncached_in = tel.tokens_in;
            (
                false,
                cached_prefix,
                uncached_in,
                ctx_before
                    .saturating_add(tel.tokens_in)
                    .saturating_add(tel.tokens_out),
            )
        };
        let reas_toks = tel.reasoning_tokens_by_rung[new_rung as usize];
        self.current_rung = new_rung;
        self.active_main_tier = Some(new_tier);
        self.live_context_tokens = ctx_after;
        if new_rung <= Rung::LowHigh {
            if tel.consecutive_test_failures > 0 || tel.tool_calls_without_progress >= 2 {
                self.weak_reasoning_burn_no_progress = self
                    .weak_reasoning_burn_no_progress
                    .saturating_add(reas_toks);
            } else {
                self.weak_reasoning_burn_no_progress = 0;
            }
        } else {
            self.weak_reasoning_burn_no_progress = 0;
            if new_rung == Rung::StrongMed {
                if tel.consecutive_test_failures > 0 {
                    self.failures_since_strong = self.failures_since_strong.saturating_add(1);
                } else {
                    self.failures_since_strong = 0;
                }
            }
        }
        EscalationDecision {
            step_idx: tel.step_idx,
            rung: new_rung,
            tier: new_tier,
            effort: new_eff,
            use_subagent: false,
            recommend_swarm,
            escalated_from,
            escalation_reasons: reasons,
            is_weak_to_strong_jump: is_weak_to_strong,
            compaction_triggered,
            compacted_from_tokens: compacted_from,
            compacted_to_tokens: compacted_to,
            cache_miss,
            live_context_before: ctx_before,
            live_context_after: ctx_after,
            cached_prefix_tokens: cached_prefix,
            uncached_input_tokens: uncached_in,
            output_tokens: tel.tokens_out,
            reasoning_tokens: reas_toks,
            compaction_cost_tokens_cached: comp_cached,
            compaction_cost_tokens_uncached: comp_uncached,
            compaction_cost_tokens_out: comp_out,
            compaction_summarizer_tier: comp_tier,
        }
    }
}

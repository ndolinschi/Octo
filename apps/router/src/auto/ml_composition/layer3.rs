use std::fs;

use serde::{Deserialize, Serialize};

use super::validate::MAX_REMAINING_TURNS;

const EMBEDDED_WEIGHTS: &str = include_str!("classifier_weights.json");

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextAction {
    Keep,
    MaskOldToolOutputs,
    CompactSummarize,
    BranchFreshSubagent,
    DropStaleReset,
}

impl ContextAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Keep => "keep",
            Self::MaskOldToolOutputs => "mask_old_tool_outputs",
            Self::CompactSummarize => "compact_summarize",
            Self::BranchFreshSubagent => "branch_fresh_subagent",
            Self::DropStaleReset => "drop_stale_reset",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PricingProfile {
    pub name: String,
    pub p_in: f64,
    pub p_out: f64,
    pub alpha: f64,
    pub beta: f64,
    pub c_cliff: u32,
    pub cliff_in_mult: f64,
    pub cliff_out_mult: f64,
    pub subagent_p_in: f64,
    pub subagent_p_out: f64,
    pub static_sys_tokens: u32,
}

pub fn profile(name: &str) -> PricingProfile {
    match name {
        "flat_1m_no_cliff" => PricingProfile {
            name: "flat_1m_no_cliff".into(),
            p_in: 3.0,
            p_out: 15.0,
            alpha: 0.10,
            beta: 1.25,
            c_cliff: 10_000_000,
            cliff_in_mult: 1.0,
            cliff_out_mult: 1.0,
            subagent_p_in: 0.80,
            subagent_p_out: 4.0,
            static_sys_tokens: 4_000,
        },
        "gpt6_272k_cliff" => PricingProfile {
            name: "gpt6_272k_cliff".into(),
            p_in: 2.0,
            p_out: 10.0,
            alpha: 0.10,
            beta: 1.0,
            c_cliff: 272_000,
            cliff_in_mult: 2.0,
            cliff_out_mult: 1.5,
            subagent_p_in: 0.80,
            subagent_p_out: 4.0,
            static_sys_tokens: 4_000,
        },
        "haiku_100k_cliff" => PricingProfile {
            name: "haiku_100k_cliff".into(),
            p_in: 0.25,
            p_out: 1.25,
            alpha: 0.10,
            beta: 1.25,
            c_cliff: 100_000,
            cliff_in_mult: 5.0,
            cliff_out_mult: 5.0,
            subagent_p_in: 0.80,
            subagent_p_out: 4.0,
            static_sys_tokens: 4_000,
        },
        _ => PricingProfile {
            name: "frontier_200k_cliff".into(),
            p_in: 3.0,
            p_out: 15.0,
            alpha: 0.10,
            beta: 1.25,
            c_cliff: 200_000,
            cliff_in_mult: 2.0,
            cliff_out_mult: 1.5,
            subagent_p_in: 0.80,
            subagent_p_out: 4.0,
            static_sys_tokens: 4_000,
        },
    }
}

pub fn effective_rates(total_input_tokens: u32, p: &PricingProfile) -> (f64, f64) {
    if total_input_tokens > p.c_cliff {
        (p.p_in * p.cliff_in_mult, p.p_out * p.cliff_out_mult)
    } else {
        (p.p_in, p.p_out)
    }
}

pub fn turn_cost(
    cached_prefix_tokens: u32,
    new_input_tokens: u32,
    output_tokens: u32,
    p: &PricingProfile,
    uncached_cold_tokens: u32,
) -> f64 {
    let total_in = cached_prefix_tokens
        .saturating_add(new_input_tokens)
        .saturating_add(uncached_cold_tokens);
    let (r_in, r_out) = effective_rates(total_in, p);
    let in_cost = (r_in / 1e6)
        * (p.alpha * f64::from(cached_prefix_tokens)
            + p.beta * f64::from(new_input_tokens)
            + f64::from(uncached_cold_tokens));
    let out_cost = (r_out / 1e6) * f64::from(output_tokens);
    in_cost + out_cost
}

pub fn context_rot_retention(context_tokens: u32, stale_ratio: f64, tool_noise_ratio: f64) -> f64 {
    let c = context_tokens;
    let length_factor = if c <= 24_000 {
        1.0
    } else {
        let x = (f64::from(c) / 24_000.0).ln() / std::f64::consts::LN_2;
        1.0 / (1.0 + 0.045 * x.powf(1.85))
    };
    let stale_penalty = 0.28 * stale_ratio.clamp(0.0, 1.0);
    let noise_excess = (tool_noise_ratio.clamp(0.0, 1.0) - 0.35).max(0.0);
    let noise_penalty = 0.14 * noise_excess;
    (length_factor - stale_penalty - noise_penalty).clamp(0.30, 1.0)
}

pub fn compaction_call_cost(
    context_tokens: u32,
    p: &PricingProfile,
    cache_safe_fork: bool,
    summary_floor: u32,
) -> (f64, u32) {
    let gamma = 0.15;
    let compact_prompt_tokens = 600;
    let c_new = {
        let body = (p.static_sys_tokens as f64
            + gamma * f64::from(context_tokens.saturating_sub(p.static_sys_tokens)))
        .round() as u32;
        body.max(p.static_sys_tokens.saturating_add(summary_floor))
    }
    .min(context_tokens);
    let summary_out_tokens = c_new.saturating_sub(p.static_sys_tokens).max(1_000);
    let cost = if cache_safe_fork {
        turn_cost(
            context_tokens,
            compact_prompt_tokens,
            summary_out_tokens,
            p,
            0,
        )
    } else {
        turn_cost(
            0,
            0,
            summary_out_tokens,
            p,
            context_tokens.saturating_add(compact_prompt_tokens),
        )
    };
    (cost, c_new)
}

fn clamp_turns(remaining_turns: u32) -> u32 {
    remaining_turns.min(MAX_REMAINING_TURNS)
}

fn future_cost_keep(
    context_tokens: u32,
    remaining_turns: u32,
    avg_new: u32,
    avg_out: u32,
    p: &PricingProfile,
) -> f64 {
    let remaining_turns = clamp_turns(remaining_turns);
    let mut total = 0.0;
    let mut c = context_tokens;
    for _ in 0..remaining_turns {
        total += turn_cost(c, avg_new, avg_out, p, 0);
        c = c.saturating_add(avg_new);
    }
    total
}

fn future_cost_compact(
    context_tokens: u32,
    remaining_turns: u32,
    avg_new: u32,
    avg_out: u32,
    p: &PricingProfile,
) -> f64 {
    let remaining_turns = clamp_turns(remaining_turns);
    if remaining_turns == 0 {
        return 0.0;
    }
    let (c_cost, c_new) = compaction_call_cost(context_tokens, p, true, 3_000);
    let mut total = c_cost;
    let summary_body = c_new.saturating_sub(p.static_sys_tokens);
    total += turn_cost(
        p.static_sys_tokens,
        summary_body.saturating_add(avg_new),
        avg_out,
        p,
        0,
    );
    let mut c = c_new.saturating_add(avg_new);
    for _ in 1..remaining_turns {
        total += turn_cost(c, avg_new, avg_out, p, 0);
        c = c.saturating_add(avg_new);
    }
    total
}

fn future_cost_mask(
    context_tokens: u32,
    maskable_tool_tokens: u32,
    remaining_turns: u32,
    avg_new: u32,
    avg_out: u32,
    p: &PricingProfile,
) -> f64 {
    let remaining_turns = clamp_turns(remaining_turns);
    if remaining_turns == 0 {
        return 0.0;
    }
    let c_new = p
        .static_sys_tokens
        .saturating_add(2_000)
        .max(context_tokens.saturating_sub(maskable_tool_tokens));
    let dynamic_body = c_new.saturating_sub(p.static_sys_tokens);
    let mut total = turn_cost(
        p.static_sys_tokens,
        dynamic_body.saturating_add(avg_new),
        avg_out,
        p,
        0,
    );
    let mut c = c_new.saturating_add(avg_new);
    for _ in 1..remaining_turns {
        total += turn_cost(c, avg_new, avg_out, p, 0);
        c = c.saturating_add(avg_new);
    }
    total
}

fn future_cost_branch_subagent(
    context_tokens: u32,
    noisy_turn_input_tokens: u32,
    remaining_turns: u32,
    avg_new: u32,
    avg_out: u32,
    p: &PricingProfile,
) -> f64 {
    let remaining_turns = clamp_turns(remaining_turns);
    if remaining_turns == 0 {
        return 0.0;
    }
    let subagent_summary_tokens: u32 = 800;
    let sub_in = p.static_sys_tokens.saturating_add(noisy_turn_input_tokens);
    let sub_cost = (p.subagent_p_in / 1e6) * f64::from(sub_in)
        + (p.subagent_p_out / 1e6) * f64::from(subagent_summary_tokens);
    let main_turn1 = turn_cost(
        context_tokens,
        subagent_summary_tokens.saturating_add(400),
        avg_out,
        p,
        0,
    );
    let rest = future_cost_keep(
        context_tokens
            .saturating_add(subagent_summary_tokens)
            .saturating_add(400),
        remaining_turns.saturating_sub(1),
        avg_new,
        avg_out,
        p,
    );
    sub_cost + main_turn1 + rest
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SessionState {
    pub context_tokens: u32,
    pub tool_output_tokens: u32,
    pub maskable_tool_tokens: u32,
    pub stale_turn_ratio: f64,
    pub topic_similarity_drop: f64,
    pub estimated_remaining_turns: u32,
    pub cache_hit_streak: u32,
    pub upcoming_tool_tokens: u32,
    pub avg_new_tokens_per_turn: u32,
    pub avg_out_tokens_per_turn: u32,
    pub turns_since_last_action: u32,
    pub cache_ttl: super::short_session::CacheTtl,
    pub min_cache_prefix_tokens: u64,
    pub declared_short_task: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_turns_hint: Option<u32>,
    pub turn_index: u32,
}

impl SessionState {
    pub fn normalize(&mut self) {
        self.estimated_remaining_turns = self.estimated_remaining_turns.min(MAX_REMAINING_TURNS);
        self.maskable_tool_tokens = self.maskable_tool_tokens.min(self.context_tokens);
        self.tool_output_tokens = self.tool_output_tokens.min(self.context_tokens);
    }

    pub fn to_feature_vector(&self, p: &PricingProfile) -> [f64; 10] {
        let c = self.context_tokens.max(1);
        let tool_share = (f64::from(self.tool_output_tokens.min(c)) / f64::from(c)).clamp(0.0, 1.0);
        let mask_share =
            (f64::from(self.maskable_tool_tokens.min(c)) / f64::from(c)).clamp(0.0, 1.0);
        let rot_ret = context_rot_retention(c, self.stale_turn_ratio, tool_share);
        let rot_risk = 1.0 - rot_ret;
        let cliff_ref = p.c_cliff.min(300_000);
        let dist_cliff = (f64::from(cliff_ref) - f64::from(c)) / f64::from(cliff_ref.max(1));
        [
            (f64::from(c) / 200_000.0).min(5.0),
            dist_cliff.clamp(-3.0, 1.5),
            tool_share,
            mask_share,
            self.stale_turn_ratio.clamp(0.0, 1.0),
            self.topic_similarity_drop.clamp(0.0, 1.0),
            f64::from(self.estimated_remaining_turns.min(60)) / 30.0,
            f64::from(self.cache_hit_streak.min(20)) / 10.0,
            rot_risk,
            f64::from(self.upcoming_tool_tokens.min(40_000)) / 20_000.0,
        ]
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct FastMultinomialClassifier {
    w: [[f64; 5]; 10],
    b: [f64; 5],
    mean: [f64; 10],
    std: [f64; 10],
}

#[derive(Deserialize)]
struct WeightsFile {
    #[serde(rename = "W")]
    w: Vec<Vec<f64>>,
    b: Vec<f64>,
    mean: Vec<f64>,
    std: Vec<f64>,
}

impl FastMultinomialClassifier {
    pub fn embedded() -> Self {
        Self::from_json(EMBEDDED_WEIGHTS).expect("embedded classifier weights")
    }

    pub fn load_path(path: &str) -> Result<Self, String> {
        let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
        Self::from_json(&text)
    }

    fn from_json(text: &str) -> Result<Self, String> {
        let data: WeightsFile = serde_json::from_str(text).map_err(|e| e.to_string())?;
        Ok(Self {
            w: matrix10x5(&data.w),
            b: vec5(&data.b),
            mean: vec10(&data.mean),
            std: vec10(&data.std),
        })
    }

    fn predict_proba(&self, x: &[f64; 10]) -> [f64; 5] {
        let mut logits = [0.0; 5];
        for (j, logit) in logits.iter_mut().enumerate() {
            let mut sum = self.b[j];
            for (i, feat) in x.iter().enumerate() {
                let norm = (feat - self.mean[i]) / self.std[i].max(1e-8);
                sum += norm * self.w[i][j];
            }
            *logit = sum;
        }
        softmax5(&logits)
    }
}

fn softmax5(logits: &[f64; 5]) -> [f64; 5] {
    let max = logits.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    let mut exps = [0.0; 5];
    let mut sum = 0.0;
    for (i, logit) in logits.iter().enumerate() {
        exps[i] = (logit - max).exp();
        sum += exps[i];
    }
    for v in &mut exps {
        *v /= sum;
    }
    exps
}

fn matrix10x5(rows: &[Vec<f64>]) -> [[f64; 5]; 10] {
    let mut out = [[0.0; 5]; 10];
    for (i, row) in rows.iter().take(10).enumerate() {
        for (j, v) in row.iter().take(5).enumerate() {
            out[i][j] = *v;
        }
    }
    out
}

fn vec5(v: &[f64]) -> [f64; 5] {
    let mut out = [0.0; 5];
    for (i, x) in v.iter().take(5).enumerate() {
        out[i] = *x;
    }
    out
}

fn vec10(v: &[f64]) -> [f64; 10] {
    let mut out = [0.0; 10];
    for (i, x) in v.iter().take(10).enumerate() {
        out[i] = *x;
    }
    out
}

#[derive(Clone, Debug, PartialEq)]
pub struct OctoHybridContextPolicy {
    clf: FastMultinomialClassifier,
    pub pricing: PricingProfile,
}

impl OctoHybridContextPolicy {
    pub fn new(clf: FastMultinomialClassifier, pricing: PricingProfile) -> Self {
        Self { clf, pricing }
    }

    pub fn decide(&self, s: &SessionState) -> (ContextAction, [f64; 5]) {
        let x = s.to_feature_vector(&self.pricing);
        let probs = self.clf.predict_proba(&x);
        if s.topic_similarity_drop >= 0.65
            && s.context_tokens >= 25_000
            && s.stale_turn_ratio >= 0.25
        {
            return (ContextAction::DropStaleReset, probs);
        }
        if s.upcoming_tool_tokens >= 10_000 && s.estimated_remaining_turns >= 2 {
            let r = s.estimated_remaining_turns.max(2);
            let c_sub = future_cost_branch_subagent(
                s.context_tokens,
                s.upcoming_tool_tokens,
                r,
                s.avg_new_tokens_per_turn,
                s.avg_out_tokens_per_turn,
                &self.pricing,
            );
            let c_direct = future_cost_keep(
                s.context_tokens.saturating_add(s.upcoming_tool_tokens),
                r.saturating_sub(1),
                s.avg_new_tokens_per_turn,
                s.avg_out_tokens_per_turn,
                &self.pricing,
            ) + (self.pricing.p_in / 1e6)
                * self.pricing.beta
                * f64::from(s.upcoming_tool_tokens);
            if c_sub < c_direct {
                return (ContextAction::BranchFreshSubagent, probs);
            }
        }
        let r = s.estimated_remaining_turns.max(1);
        let c_keep = future_cost_keep(
            s.context_tokens,
            r,
            s.avg_new_tokens_per_turn,
            s.avg_out_tokens_per_turn,
            &self.pricing,
        );
        let approaching_cliff = f64::from(
            s.context_tokens
                .saturating_add(s.avg_new_tokens_per_turn.saturating_mul(2)),
        ) >= f64::from((self.pricing.c_cliff as f64 * 0.88) as u32);
        let rot_now = context_rot_retention(
            s.context_tokens,
            s.stale_turn_ratio,
            f64::from(s.tool_output_tokens) / f64::from(s.context_tokens.max(1)),
        );
        let can_mask = s.maskable_tool_tokens >= 18_000
            && (s.turns_since_last_action >= 5 || approaching_cliff)
            && r >= 4;
        let c_mask = if can_mask {
            future_cost_mask(
                s.context_tokens,
                s.maskable_tool_tokens,
                r,
                s.avg_new_tokens_per_turn,
                s.avg_out_tokens_per_turn,
                &self.pricing,
            )
        } else {
            f64::INFINITY
        };
        let can_compact = s.context_tokens >= 60_000
            && (s.turns_since_last_action >= 6 || approaching_cliff || rot_now < 0.78)
            && (r >= 5 || approaching_cliff);
        let c_comp = if can_compact {
            future_cost_compact(
                s.context_tokens,
                r,
                s.avg_new_tokens_per_turn,
                s.avg_out_tokens_per_turn,
                &self.pricing,
            )
        } else {
            f64::INFINITY
        };
        let tool_share = f64::from(s.tool_output_tokens) / f64::from(s.context_tokens.max(1));
        let rot_after_keep = context_rot_retention(
            s.context_tokens
                .saturating_add((r as f64 * 0.5 * f64::from(s.avg_new_tokens_per_turn)) as u32),
            s.stale_turn_ratio,
            tool_share,
        );
        let rot_after_mask = context_rot_retention(
            s.context_tokens
                .saturating_sub(s.maskable_tool_tokens)
                .max(12_000),
            s.stale_turn_ratio,
            0.15,
        );
        let q_cost_keep = (0.86 - rot_after_keep).max(0.0) * 1.10;
        let q_cost_mask = (0.86 - rot_after_mask).max(0.0) * 1.10 + 0.012;
        let q_cost_comp = 0.035;
        let score_keep = c_keep + q_cost_keep - 0.03 * probs[0];
        let score_mask = c_mask + q_cost_mask - 0.03 * probs[1];
        let score_comp = c_comp + q_cost_comp - 0.03 * probs[2];
        if approaching_cliff && r >= 3 {
            if can_mask
                && s.context_tokens.saturating_sub(s.maskable_tool_tokens)
                    < ((self.pricing.c_cliff as f64 * 0.75) as u32)
                && score_mask <= score_comp + 0.05
            {
                return (ContextAction::MaskOldToolOutputs, probs);
            }
            if can_compact {
                return (ContextAction::CompactSummarize, probs);
            }
        }
        let best_score = score_keep.min(score_mask).min(score_comp);
        if best_score == score_mask && can_mask && score_mask < score_keep - 0.015 {
            return (ContextAction::MaskOldToolOutputs, probs);
        }
        if best_score == score_comp && can_compact && score_comp < score_keep - 0.02 {
            return (ContextAction::CompactSummarize, probs);
        }
        (ContextAction::Keep, probs)
    }
}

pub const STANDARD_3TIER_RATES: [(f64, f64); 3] = [(0.80, 4.0), (3.0, 15.0), (15.0, 75.0)];

pub struct CliffCostInput {
    pub tier: u8,
    pub cached_prefix_tokens: u32,
    pub uncached_input_tokens: u32,
    pub output_tokens: u32,
    pub reasoning_tokens: u32,
    pub cliff_tokens: u32,
    pub cache_read_mult: f64,
    pub cliff_in_mult: f64,
    pub cliff_out_mult: f64,
    pub cache_write_enabled: bool,
    pub cache_write_multiplier: f64,
    pub warm_cache: bool,
}

impl CliffCostInput {
    #[allow(clippy::too_many_arguments)]
    pub fn legacy_tier2(
        tier: u8,
        cached_prefix_tokens: u32,
        uncached_input_tokens: u32,
        output_tokens: u32,
        reasoning_tokens: u32,
        cliff_tokens: u32,
        cache_read_mult: f64,
        cliff_in_mult: f64,
        cliff_out_mult: f64,
    ) -> Self {
        Self {
            tier,
            cached_prefix_tokens,
            uncached_input_tokens,
            output_tokens,
            reasoning_tokens,
            cliff_tokens,
            cache_read_mult,
            cliff_in_mult,
            cliff_out_mult,
            cache_write_enabled: true,
            cache_write_multiplier: 1.25,
            warm_cache: cached_prefix_tokens > 0,
        }
    }
}

pub fn compute_cliff_aware_cost_usd(input: &CliffCostInput) -> (f64, bool) {
    let tier = input.tier.min(2) as usize;
    let (mut in_r, mut out_r) = STANDARD_3TIER_RATES[tier];
    let total_in = u64::from(
        input
            .cached_prefix_tokens
            .saturating_add(input.uncached_input_tokens),
    );
    let crossed = total_in > u64::from(input.cliff_tokens);
    if crossed {
        in_r *= input.cliff_in_mult;
        out_r *= input.cliff_out_mult;
    }
    let in_cost = if input.cache_write_enabled {
        let cached_rate = f64::from(input.cached_prefix_tokens) * input.cache_read_mult;
        let write_mult = if input.warm_cache {
            1.0
        } else {
            input.cache_write_multiplier
        };
        let uncached_rate = f64::from(input.uncached_input_tokens) * write_mult;
        (cached_rate + uncached_rate) * in_r / 1e6
    } else {
        total_in as f64 * in_r / 1e6
    };
    let out_tok = u64::from(input.output_tokens.saturating_add(input.reasoning_tokens));
    let cost = in_cost + out_tok as f64 * out_r / 1e6;
    (cost, crossed)
}

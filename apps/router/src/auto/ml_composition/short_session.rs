use serde::{Deserialize, Serialize};

pub const RULE_VERSION: &str = "octo_short_session_rule_v1";
pub const DEFAULT_MIN_CACHE_PREFIX_TOKENS: u64 = 1024;
pub const CACHE_READ_MULTIPLIER: f64 = 0.10;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CacheTtl {
    #[serde(rename = "5m")]
    #[default]
    FiveMin,
    #[serde(rename = "1h")]
    OneHour,
}

impl CacheTtl {
    pub fn parse(s: &str) -> Self {
        Self::try_parse(s).unwrap_or(Self::FiveMin)
    }

    pub fn try_parse(s: &str) -> Result<Self, &'static str> {
        match s.trim() {
            "5m" | "5M" => Ok(Self::FiveMin),
            "1h" | "1H" | "one_hour" => Ok(Self::OneHour),
            _ => Err("cache_ttl must be \"5m\" or \"1h\""),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::FiveMin => "5m",
            Self::OneHour => "1h",
        }
    }

    pub fn cache_write_multiplier(self) -> f64 {
        match self {
            Self::FiveMin => 1.25,
            Self::OneHour => 2.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct ShortSessionInputs {
    pub cache_ttl: CacheTtl,
    pub min_cache_prefix_tokens: u64,
    pub declared_short_task: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_turns_hint: Option<u32>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ShortSessionInputsPatch {
    pub cache_ttl: Option<String>,
    pub min_cache_prefix_tokens: Option<u64>,
    pub declared_short_task: Option<bool>,
    pub expected_turns_hint: Option<u32>,
}

impl ShortSessionInputs {
    pub fn normalized_min_cache_prefix(&self) -> u64 {
        if self.min_cache_prefix_tokens == 0 {
            DEFAULT_MIN_CACHE_PREFIX_TOKENS
        } else {
            self.min_cache_prefix_tokens
        }
    }

    pub fn apply_patch(&mut self, patch: &ShortSessionInputsPatch) -> Result<(), &'static str> {
        validate_short_session_patch(patch)?;
        if let Some(ref ttl) = patch.cache_ttl {
            self.cache_ttl = CacheTtl::try_parse(ttl)?;
        }
        if let Some(min) = patch.min_cache_prefix_tokens {
            self.min_cache_prefix_tokens = min;
        }
        if let Some(declared) = patch.declared_short_task {
            self.declared_short_task = declared;
        }
        if let Some(hint) = patch.expected_turns_hint {
            self.expected_turns_hint = Some(hint);
        }
        Ok(())
    }
}

pub fn validate_short_session_patch(patch: &ShortSessionInputsPatch) -> Result<(), &'static str> {
    if let Some(ref ttl) = patch.cache_ttl {
        CacheTtl::try_parse(ttl)?;
    }
    if patch.expected_turns_hint == Some(0) {
        return Err("expected_turns_hint must be positive when provided");
    }
    Ok(())
}

pub fn short_session_prompt_prefix_tokens(context_tokens: u32, step_input_tokens: u32) -> u64 {
    u64::from(context_tokens.saturating_add(step_input_tokens))
}

pub fn resolve_warm_cache_for_context(explicit: Option<bool>, cache_hit_streak: u32) -> bool {
    explicit.unwrap_or(cache_hit_streak > 0)
}

pub fn resolve_warm_cache_for_compose_step(
    cache_hit_streak: u32,
    active_main_tier: Option<u8>,
    last_cache_miss: bool,
) -> bool {
    cache_hit_streak > 0 && active_main_tier.is_some() && !last_cache_miss
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct ShortSessionOutcome {
    pub rule_version: &'static str,
    pub declared_short: bool,
    pub short_1h: bool,
    pub cache_write_enabled: bool,
    pub cache_ttl: CacheTtl,
    pub min_cache_prefix_tokens: u64,
    pub cache_write_multiplier: f64,
    pub n_star_cache: f64,
    pub allow_tier_deescalation: bool,
}

pub fn n_star_cache_break_even(cache_read_mult: f64, cache_write_mult: f64) -> f64 {
    if !cache_read_mult.is_finite() || !cache_write_mult.is_finite() {
        return f64::NAN;
    }
    let denom = 1.0 - cache_read_mult;
    if denom <= f64::EPSILON {
        return f64::INFINITY;
    }
    let n = (cache_write_mult - cache_read_mult) / denom;
    if !n.is_finite() {
        return f64::NAN;
    }
    n.max(1.0)
}

pub fn evaluate_octo_short_session_rule_v1(
    turn_index: u32,
    prompt_prefix_tokens: u64,
    warm_cache: bool,
    inputs: &ShortSessionInputs,
) -> ShortSessionOutcome {
    let min_prefix = inputs.normalized_min_cache_prefix();
    let declared_short = inputs.declared_short_task && turn_index < 6;
    let short_1h = declared_short
        && inputs.cache_ttl == CacheTtl::OneHour
        && inputs.expected_turns_hint.is_none_or(|n| n <= 5);
    let meets_min_prefix = prompt_prefix_tokens >= min_prefix;
    let cache_write_enabled = meets_min_prefix && !short_1h;
    let write_mult = inputs.cache_ttl.cache_write_multiplier();
    let n_star = n_star_cache_break_even(CACHE_READ_MULTIPLIER, write_mult);
    let allow_tier_deescalation = short_1h || (!warm_cache && prompt_prefix_tokens < min_prefix);
    ShortSessionOutcome {
        rule_version: RULE_VERSION,
        declared_short,
        short_1h,
        cache_write_enabled,
        cache_ttl: inputs.cache_ttl,
        min_cache_prefix_tokens: min_prefix,
        cache_write_multiplier: write_mult,
        n_star_cache: n_star,
        allow_tier_deescalation,
    }
}

pub fn rung_tier_floor(rung: super::layer2::Rung) -> u8 {
    rung.spec().0
}

pub fn sticky_resolve_tier(
    req_tier: u8,
    current_main_tier: Option<u8>,
    proposed_tier: u8,
    outcome: &ShortSessionOutcome,
) -> u8 {
    let cur = current_main_tier.unwrap_or(req_tier);
    if req_tier > cur {
        proposed_tier.max(req_tier)
    } else if req_tier < cur {
        if outcome.allow_tier_deescalation {
            req_tier
        } else {
            cur.max(proposed_tier)
        }
    } else {
        proposed_tier.max(cur)
    }
}

pub fn adjust_rung_for_tier(target_tier: u8, proposed: super::layer2::Rung) -> super::layer2::Rung {
    let target = target_tier.min(2);
    let mut rung = proposed;
    let mut steps = 0u8;
    while rung_tier_floor(rung) > target && (rung as u8) > 0 && steps < 8 {
        rung = super::layer2::Rung::from_raw((rung as u8).saturating_sub(1));
        steps += 1;
    }
    if rung_tier_floor(rung) < target {
        rung = match target {
            2 => super::layer2::Rung::FrontierHigh,
            1 => super::layer2::Rung::StrongMed,
            _ => rung,
        };
    }
    rung
}

#[derive(Clone, Copy, Debug)]
pub struct CacheAwareTurnInput {
    pub cached_prefix_tokens: u32,
    pub uncached_input_tokens: u32,
    pub output_tokens: u32,
    pub reasoning_tokens: u32,
    pub cache_write_enabled: bool,
    pub cache_write_multiplier: f64,
    pub warm_cache: bool,
}

pub fn cache_aware_input_cost_usd(
    input_tokens_rate_per_mtok: f64,
    turn: &CacheAwareTurnInput,
) -> f64 {
    if !turn.cache_write_enabled {
        let all = u64::from(
            turn.cached_prefix_tokens
                .saturating_add(turn.uncached_input_tokens),
        );
        return all as f64 * input_tokens_rate_per_mtok / 1e6;
    }
    let read = f64::from(turn.cached_prefix_tokens) * CACHE_READ_MULTIPLIER;
    let write_mult = if turn.warm_cache {
        1.0
    } else {
        turn.cache_write_multiplier
    };
    let written = f64::from(turn.uncached_input_tokens) * write_mult;
    (read + written) * input_tokens_rate_per_mtok / 1e6
}

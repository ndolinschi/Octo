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
        match s.trim() {
            "1h" | "1H" | "one_hour" => Self::OneHour,
            _ => Self::FiveMin,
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

impl ShortSessionInputs {
    pub fn normalized_min_cache_prefix(&self) -> u64 {
        if self.min_cache_prefix_tokens == 0 {
            DEFAULT_MIN_CACHE_PREFIX_TOKENS
        } else {
            self.min_cache_prefix_tokens
        }
    }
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
    let denom = 1.0 - cache_read_mult;
    if denom <= f64::EPSILON {
        return f64::INFINITY;
    }
    ((cache_write_mult - cache_read_mult) / denom).max(1.0)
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
    let mut rung = proposed;
    while rung_tier_floor(rung) > target_tier && (rung as u8) > 0 {
        rung = super::layer2::Rung::from_raw((rung as u8).saturating_sub(1));
    }
    while rung_tier_floor(rung) < target_tier {
        rung = match target_tier {
            2 => super::layer2::Rung::FrontierHigh,
            1 => super::layer2::Rung::StrongMed,
            _ => rung,
        };
        if rung_tier_floor(rung) >= target_tier {
            break;
        }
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
        let all = f64::from(turn.cached_prefix_tokens + turn.uncached_input_tokens);
        return all * input_tokens_rate_per_mtok / 1e6;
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

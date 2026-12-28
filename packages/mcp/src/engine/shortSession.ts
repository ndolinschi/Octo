import { Rung } from "./types.js";

export const RULE_VERSION = "octo_short_session_rule_v1";
export const DEFAULT_MIN_CACHE_PREFIX_TOKENS = 1024;
export const CACHE_READ_MULTIPLIER = 0.1;

export type CacheTtl = "5m" | "1h";

export interface ShortSessionInputs {
  cache_ttl?: CacheTtl;
  min_cache_prefix_tokens?: number;
  declared_short_task?: boolean;
  expected_turns_hint?: number;
}

export type ShortSessionInputsPartial = {
  cache_ttl?: CacheTtl | undefined;
  min_cache_prefix_tokens?: number | undefined;
  declared_short_task?: boolean | undefined;
  expected_turns_hint?: number | undefined;
};

export function shortSessionInputsFromPartial(partial: ShortSessionInputsPartial): ShortSessionInputs {
  return {
    ...(partial.cache_ttl !== undefined ? { cache_ttl: partial.cache_ttl } : {}),
    ...(partial.min_cache_prefix_tokens !== undefined ? { min_cache_prefix_tokens: partial.min_cache_prefix_tokens } : {}),
    ...(partial.declared_short_task !== undefined ? { declared_short_task: partial.declared_short_task } : {}),
    ...(partial.expected_turns_hint !== undefined ? { expected_turns_hint: partial.expected_turns_hint } : {}),
  };
}

export interface ShortSessionOutcome {
  rule_version: typeof RULE_VERSION;
  declared_short: boolean;
  short_1h: boolean;
  cache_write_enabled: boolean;
  cache_ttl: CacheTtl;
  min_cache_prefix_tokens: number;
  cache_write_multiplier: number;
  n_star_cache: number;
  allow_tier_deescalation: boolean;
}

export function parseCacheTtl(raw: string | undefined): CacheTtl {
  if (raw === "1h" || raw === "1H" || raw === "one_hour") {
    return "1h";
  }
  return "5m";
}

export function cacheWriteMultiplier(ttl: CacheTtl): number {
  return ttl === "1h" ? 2.0 : 1.25;
}

export function normalizedMinCachePrefix(min?: number): number {
  if (!min || min <= 0) {
    return DEFAULT_MIN_CACHE_PREFIX_TOKENS;
  }
  return min;
}

export function nStarCacheBreakEven(cacheReadMult = CACHE_READ_MULTIPLIER, cacheWriteMult: number): number {
  if (!Number.isFinite(cacheReadMult) || !Number.isFinite(cacheWriteMult)) {
    return Number.NaN;
  }
  const denom = 1 - cacheReadMult;
  if (denom <= Number.EPSILON) {
    return Number.POSITIVE_INFINITY;
  }
  const n = (cacheWriteMult - cacheReadMult) / denom;
  if (!Number.isFinite(n)) {
    return Number.NaN;
  }
  return Math.max(1, n);
}

export function evaluateOctoShortSessionRuleV1(
  turnIndex: number,
  promptPrefixTokens: number,
  warmCache: boolean,
  inputs: ShortSessionInputs = {},
): ShortSessionOutcome {
  const cacheTtl = inputs.cache_ttl ?? "5m";
  const minPrefix = normalizedMinCachePrefix(inputs.min_cache_prefix_tokens);
  const declaredShort = Boolean(inputs.declared_short_task) && turnIndex < 6;
  const short1h = declaredShort && cacheTtl === "1h" && (inputs.expected_turns_hint === undefined || inputs.expected_turns_hint <= 5);
  const meetsMin = promptPrefixTokens >= minPrefix;
  const cacheWriteEnabled = meetsMin && !short1h;
  const writeMult = cacheWriteMultiplier(cacheTtl);
  return {
    rule_version: RULE_VERSION,
    declared_short: declaredShort,
    short_1h: short1h,
    cache_write_enabled: cacheWriteEnabled,
    cache_ttl: cacheTtl,
    min_cache_prefix_tokens: minPrefix,
    cache_write_multiplier: writeMult,
    n_star_cache: nStarCacheBreakEven(CACHE_READ_MULTIPLIER, writeMult),
    allow_tier_deescalation: short1h || (!warmCache && promptPrefixTokens < minPrefix),
  };
}

export function rungTierFloor(rung: Rung): number {
  if (rung >= Rung.FRONTIER_HIGH) {
    return 2;
  }
  if (rung >= Rung.STRONG_MED) {
    return 1;
  }
  return 0;
}

export function shortSessionPromptPrefixTokens(contextTokens: number, stepInputTokens: number): number {
  return contextTokens + stepInputTokens;
}

export function stickyResolveTier(reqTier: number, currentMainTier: number | null, proposedTier: number, outcome: ShortSessionOutcome): number {
  const cur = currentMainTier ?? reqTier;
  if (reqTier > cur) {
    return Math.max(proposedTier, reqTier);
  }
  if (reqTier < cur) {
    return outcome.allow_tier_deescalation ? reqTier : Math.max(cur, proposedTier);
  }
  return Math.max(proposedTier, cur);
}

function lowerRung(rung: Rung): Rung {
  switch (rung) {
    case Rung.FRONTIER_HIGH:
      return Rung.STRONG_MED;
    case Rung.STRONG_MED:
      return Rung.LOW_HIGH;
    case Rung.LOW_HIGH:
      return Rung.LOW_MED;
    case Rung.LOW_MED:
      return Rung.LOW_LOW;
    default:
      return Rung.LOW_LOW;
  }
}

export function adjustRungForTier(targetTier: number, proposed: Rung): Rung {
  const target = Math.min(targetTier, 2);
  let rung = proposed;
  let steps = 0;
  while (rungTierFloor(rung) > target && rung > Rung.LOW_LOW && steps < 8) {
    rung = lowerRung(rung);
    steps += 1;
  }
  if (rungTierFloor(rung) < target) {
    rung = target >= 2 ? Rung.FRONTIER_HIGH : target >= 1 ? Rung.STRONG_MED : rung;
  }
  return rung;
}

export interface CacheAwareCliffCostInput {
  tier: number;
  cached_prefix_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cliff_tokens: number;
  cache_read_mult: number;
  cliff_in_mult: number;
  cliff_out_mult: number;
  cache_write_enabled: boolean;
  cache_write_multiplier: number;
  warm_cache: boolean;
}

export function computeCliffAwareCostWithCache(input: CacheAwareCliffCostInput, rates: Record<number, readonly [number, number]>): [number, boolean] {
  const pair = rates[input.tier] ?? rates[2] ?? [15, 75];
  let inR = pair[0];
  let outR = pair[1];
  const totalIn = Math.min(Number.MAX_SAFE_INTEGER, input.cached_prefix_tokens) + Math.min(Number.MAX_SAFE_INTEGER, input.uncached_input_tokens);
  const crossed = totalIn > input.cliff_tokens;
  if (crossed) {
    inR *= input.cliff_in_mult;
    outR *= input.cliff_out_mult;
  }
  let inCost: number;
  if (input.cache_write_enabled) {
    const cachedRate = input.cached_prefix_tokens * input.cache_read_mult;
    const writeMult = input.warm_cache ? 1.0 : input.cache_write_multiplier;
    const uncachedRate = input.uncached_input_tokens * writeMult;
    inCost = ((cachedRate + uncachedRate) * inR) / 1e6;
  } else {
    inCost = (totalIn * inR) / 1e6;
  }
  const cost = inCost + ((input.output_tokens + input.reasoning_tokens) * outR) / 1e6;
  return [cost, crossed];
}

import type { ContextAction } from "./types.js";

export interface PricingProfile {
  name: string;
  p_in: number;
  p_out: number;
  alpha: number;
  beta: number;
  c_cliff: number;
  cliff_in_mult: number;
  cliff_out_mult: number;
  subagent_p_in: number;
  subagent_p_out: number;
  static_sys_tokens: number;
}

export const PROFILES: Record<string, PricingProfile> = {
  frontier_200k_cliff: {
    name: "frontier_200k_cliff",
    p_in: 3.0,
    p_out: 15.0,
    alpha: 0.1,
    beta: 1.25,
    c_cliff: 200_000,
    cliff_in_mult: 2.0,
    cliff_out_mult: 1.5,
    subagent_p_in: 0.8,
    subagent_p_out: 4.0,
    static_sys_tokens: 4_000,
  },
  flat_1m_no_cliff: {
    name: "flat_1m_no_cliff",
    p_in: 3.0,
    p_out: 15.0,
    alpha: 0.1,
    beta: 1.25,
    c_cliff: 10_000_000,
    cliff_in_mult: 1.0,
    cliff_out_mult: 1.0,
    subagent_p_in: 0.8,
    subagent_p_out: 4.0,
    static_sys_tokens: 4_000,
  },
  gpt6_272k_cliff: {
    name: "gpt6_272k_cliff",
    p_in: 2.0,
    p_out: 10.0,
    alpha: 0.1,
    beta: 1.0,
    c_cliff: 272_000,
    cliff_in_mult: 2.0,
    cliff_out_mult: 1.5,
    subagent_p_in: 0.8,
    subagent_p_out: 4.0,
    static_sys_tokens: 4_000,
  },
  haiku_100k_cliff: {
    name: "haiku_100k_cliff",
    p_in: 0.25,
    p_out: 1.25,
    alpha: 0.1,
    beta: 1.25,
    c_cliff: 100_000,
    cliff_in_mult: 5.0,
    cliff_out_mult: 5.0,
    subagent_p_in: 0.25,
    subagent_p_out: 1.25,
    static_sys_tokens: 4_000,
  },
};

export const MAX_REMAINING_TURNS = 1000;

export function clampRemainingTurns(n: number): number {
  if (!Number.isFinite(n)) {
    return 0;
  }
  return Math.min(MAX_REMAINING_TURNS, Math.max(0, Math.floor(n)));
}

export function effectiveRates(totalInputTokens: number, p: PricingProfile): { rIn: number; rOut: number } {
  if (totalInputTokens > p.c_cliff) {
    return { rIn: p.p_in * p.cliff_in_mult, rOut: p.p_out * p.cliff_out_mult };
  }
  return { rIn: p.p_in, rOut: p.p_out };
}

export function turnCost(cachedPrefixTokens: number, newInputTokens: number, outputTokens: number, p: PricingProfile, uncachedColdTokens = 0): number {
  const totalIn = Math.max(0, cachedPrefixTokens) + Math.max(0, newInputTokens) + Math.max(0, uncachedColdTokens);
  const { rIn, rOut } = effectiveRates(totalIn, p);
  const inCost = (rIn / 1e6) * (p.alpha * Math.max(0, cachedPrefixTokens) + p.beta * Math.max(0, newInputTokens) + 1.0 * Math.max(0, uncachedColdTokens));
  const outCost = (rOut / 1e6) * Math.max(0, outputTokens);
  return inCost + outCost;
}

export function contextRotRetention(contextTokens: number, staleRatio = 0, toolNoiseRatio = 0): number {
  const c = Math.max(0, contextTokens);
  let lengthFactor: number;
  if (c <= 24_000) {
    lengthFactor = 1.0;
  } else {
    const x = Math.log2(c / 24_000);
    lengthFactor = 1.0 / (1.0 + 0.045 * x ** 1.85);
  }
  const stalePenalty = 0.28 * Math.max(0, Math.min(1, staleRatio));
  const noiseExcess = Math.max(0, Math.min(1, toolNoiseRatio) - 0.35);
  const noisePenalty = 0.14 * noiseExcess;
  return Math.max(0.3, Math.min(1.0, lengthFactor - stalePenalty - noisePenalty));
}

export function compactionCallCost(
  contextTokens: number,
  p: PricingProfile,
  gamma = 0.15,
  cacheSafeFork = true,
  summaryFloor = 3_000,
  compactPromptTokens = 600,
): [number, number] {
  const cNew = Math.min(
    contextTokens,
    Math.max(p.static_sys_tokens + summaryFloor, Math.round(p.static_sys_tokens + gamma * Math.max(0, contextTokens - p.static_sys_tokens))),
  );
  const summaryOutTokens = Math.max(1_000, cNew - p.static_sys_tokens);
  const cost = cacheSafeFork
    ? turnCost(contextTokens, compactPromptTokens, summaryOutTokens, p)
    : turnCost(0, 0, summaryOutTokens, p, contextTokens + compactPromptTokens);
  return [cost, cNew];
}

export function futureCostKeep(contextTokens: number, remainingTurns: number, avgNew: number, avgOut: number, p: PricingProfile): number {
  let total = 0;
  let c = contextTokens;
  const turns = clampRemainingTurns(remainingTurns);
  for (let i = 0; i < turns; i += 1) {
    total += turnCost(c, avgNew, avgOut, p);
    c += avgNew;
  }
  return total;
}

export function futureCostCompact(
  contextTokens: number,
  remainingTurns: number,
  avgNew: number,
  avgOut: number,
  p: PricingProfile,
  cacheSafeFork = true,
): number {
  const turns = clampRemainingTurns(remainingTurns);
  if (turns <= 0) {
    return 0;
  }
  const [cCost, cNew] = compactionCallCost(contextTokens, p, 0.15, cacheSafeFork);
  let total = cCost;
  const summaryBody = Math.max(0, cNew - p.static_sys_tokens);
  total += turnCost(p.static_sys_tokens, summaryBody + avgNew, avgOut, p);
  let c = cNew + avgNew;
  for (let i = 1; i < turns; i += 1) {
    total += turnCost(c, avgNew, avgOut, p);
    c += avgNew;
  }
  return total;
}

export function futureCostMaskObservations(
  contextTokens: number,
  maskableToolTokens: number,
  remainingTurns: number,
  avgNew: number,
  avgOut: number,
  p: PricingProfile,
): number {
  const turns = clampRemainingTurns(remainingTurns);
  if (turns <= 0) {
    return 0;
  }
  const cNew = Math.max(p.static_sys_tokens + 2_000, contextTokens - Math.max(0, maskableToolTokens));
  const dynamicBody = Math.max(0, cNew - p.static_sys_tokens);
  let total = turnCost(p.static_sys_tokens, dynamicBody + avgNew, avgOut, p);
  let c = cNew + avgNew;
  for (let i = 1; i < turns; i += 1) {
    total += turnCost(c, avgNew, avgOut, p);
    c += avgNew;
  }
  return total;
}

export function futureCostBranchSubagent(
  contextTokens: number,
  noisyTurnInputTokens: number,
  remainingTurns: number,
  avgNew: number,
  avgOut: number,
  p: PricingProfile,
  subagentSummaryTokens = 800,
): number {
  const turns = clampRemainingTurns(remainingTurns);
  if (turns <= 0) {
    return 0;
  }
  const subIn = p.static_sys_tokens + noisyTurnInputTokens;
  const subCost = (p.subagent_p_in / 1e6) * subIn + (p.subagent_p_out / 1e6) * subagentSummaryTokens;
  const mainTurn1 = turnCost(contextTokens, subagentSummaryTokens + 400, avgOut, p);
  const rest = futureCostKeep(contextTokens + subagentSummaryTokens + 400, turns - 1, avgNew, avgOut, p);
  return subCost + mainTurn1 + rest;
}

export function computeCliffAwareCostUsd(
  tier: number,
  cachedPrefixTokens: number,
  uncachedInputTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  rates: Record<number, readonly [number, number]>,
  cacheReadMult = 0.1,
  cliffTokens = 200_000,
  cliffInMult = 2.0,
  cliffOutMult = 1.5,
  cacheOptions?: {
    cache_write_enabled?: boolean;
    cache_write_multiplier?: number;
    warm_cache?: boolean;
  },
): [number, boolean] {
  const pair = rates[tier] ?? rates[2] ?? [15, 75];
  let inR = pair[0];
  let outR = pair[1];
  const totalIn = cachedPrefixTokens + uncachedInputTokens;
  const crossed = totalIn > cliffTokens;
  if (crossed) {
    inR *= cliffInMult;
    outR *= cliffOutMult;
  }
  const cacheWriteEnabled = cacheOptions?.cache_write_enabled ?? true;
  const writeMult = cacheOptions?.cache_write_multiplier ?? 1.25;
  const warmCache = cacheOptions?.warm_cache ?? cachedPrefixTokens > 0;
  let inCost: number;
  if (cacheWriteEnabled) {
    const cachedRate = cachedPrefixTokens * cacheReadMult;
    const uncachedMult = warmCache ? 1.0 : writeMult;
    inCost = ((cachedRate + uncachedInputTokens * uncachedMult) * inR) / 1e6;
  } else {
    inCost = (totalIn * inR) / 1e6;
  }
  const cost = inCost + ((outputTokens + reasoningTokens) * outR) / 1e6;
  return [cost, crossed];
}

export const FEATURE_NAMES = [
  "context_tokens_norm",
  "distance_to_cliff_norm",
  "tool_output_share",
  "maskable_tool_share",
  "stale_turn_ratio",
  "topic_similarity_drop",
  "est_remaining_turns_norm",
  "cache_hit_streak_norm",
  "context_rot_risk",
  "upcoming_noisy_tool_norm",
] as const;

export function sessionToFeatures(
  s: {
    context_tokens: number;
    tool_output_tokens: number;
    maskable_tool_tokens: number;
    stale_turn_ratio: number;
    topic_similarity_drop: number;
    estimated_remaining_turns: number;
    cache_hit_streak: number;
    upcoming_tool_tokens: number;
  },
  p: PricingProfile,
): number[] {
  const c = Math.max(1, s.context_tokens);
  const toolShare = Math.min(1, Math.max(0, s.tool_output_tokens / c));
  const maskShare = Math.min(1, Math.max(0, s.maskable_tool_tokens / c));
  const rotRet = contextRotRetention(c, s.stale_turn_ratio, toolShare);
  const rotRisk = 1.0 - rotRet;
  const cliffRef = Math.min(p.c_cliff, 300_000);
  const distCliff = (cliffRef - c) / cliffRef;
  return [
    Math.min(c / 200_000, 5.0),
    Math.max(-3.0, Math.min(1.5, distCliff)),
    toolShare,
    maskShare,
    Math.max(0, Math.min(1, s.stale_turn_ratio)),
    Math.max(0, Math.min(1, s.topic_similarity_drop)),
    Math.min(Math.max(0, s.estimated_remaining_turns), 60) / 30.0,
    Math.min(Math.max(0, s.cache_hit_streak), 20) / 10.0,
    rotRisk,
    Math.min(Math.max(0, s.upcoming_tool_tokens), 40_000) / 20_000.0,
  ];
}

export type { ContextAction };

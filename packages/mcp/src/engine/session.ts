import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";

import {
  DEFAULT_CACHE_TTL_STEPS,
  LADDER_NO_MODEL_ML,
  layer1FromOverride,
  roundUsd6,
  type CacheSwitchPolicy,
  type L1OverrideInput,
  type L2Mode,
} from "../eval-modes.js";
import { RingBuffer, BoundedMap } from "../bounded-map.js";
import { compactionCallCost, computeCliffAwareCostUsd, type PricingProfile } from "./economics.js";
import { Layer1Router } from "./layer1.js";
import { DEFAULT_CIRCUIT_BREAKER, DEFAULT_COMPACTION, EscalationLadderStateMachine } from "./layer2.js";
import { getDefaultContextPolicy } from "./layer3.js";
import type { ContextAction, Layer1RouteResult } from "./types.js";
import {
  EFFORTS,
  EXEC_MODES,
  Rung,
  STANDARD_3TIER_RATES,
  TIERS,
  type MLRouterSignal,
  type SessionTelemetrySummary,
  type StepTelemetry,
  type UnifiedStepDecision,
} from "./types.js";
import { evaluateOctoShortSessionRuleV1, type ShortSessionInputs } from "./shortSession.js";

const MAX_STEP_DECISIONS = 200;
export const MAX_ENGINE_SESSIONS = 256;

export class UnifiedOctoSession {
  readonly sm: EscalationLadderStateMachine;
  toolOutputTokens: number;
  maskableToolTokens: number;
  turnsSinceL3Action = 0;
  cacheHitStreak = 0;
  stepCount = 0;
  readonly recentTurnDeltas = new RingBuffer<number>(5);
  readonly steps: UnifiedStepDecision[] = [];
  cacheHits = 0;
  cacheMisses = 0;
  cliffCrossings = 0;
  totalCostUsd = 0;
  baselineCostUsd = 0;
  shortInputs: ShortSessionInputs = {};
  lastShortOutcome: ReturnType<typeof evaluateOctoShortSessionRuleV1> | null = null;

  constructor(
    private readonly engine: OctoCompositionEngine,
    readonly sessionId: string,
    initialContextTokens = 3500,
    readonly enableLayer2 = true,
    readonly enableLayer3 = true,
    readonly l2Mode: L2Mode = "ladder",
    readonly cacheSwitchPolicy: CacheSwitchPolicy = "lose_on_switch",
    readonly cacheTtlSteps = DEFAULT_CACHE_TTL_STEPS,
    readonly ladderNoModelKeepL1ExecMode = false,
    readonly cliffTokens = 200_000,
    readonly compactSummaryTokens = 6000,
  ) {
    this.sm = new EscalationLadderStateMachine(DEFAULT_CIRCUIT_BREAKER, DEFAULT_COMPACTION, initialContextTokens);
    this.sm.cacheSwitchPolicy = cacheSwitchPolicy;
    this.sm.cacheTtlSteps = cacheTtlSteps;
    this.toolOutputTokens = Math.floor(initialContextTokens * 0.35);
    this.maskableToolTokens = 0;
  }

  async step(
    prompt: string,
    tel: StepTelemetry,
    options: {
      remaining_turns_est?: number;
      stale_turn_ratio?: number;
      topic_similarity_drop?: number;
      upcoming_tool_tokens?: number;
      precomputed_l1?: Layer1RouteResult;
      l1_override?: L1OverrideInput;
      cache_ttl?: "5m" | "1h";
      min_cache_prefix_tokens?: number;
      declared_short_task?: boolean;
      expected_turns_hint?: number;
    } = {},
  ): Promise<UnifiedStepDecision> {
    if (options.cache_ttl !== undefined) {
      this.shortInputs.cache_ttl = options.cache_ttl;
    }
    if (options.min_cache_prefix_tokens !== undefined) {
      this.shortInputs.min_cache_prefix_tokens = options.min_cache_prefix_tokens;
    }
    if (options.declared_short_task !== undefined) {
      this.shortInputs.declared_short_task = options.declared_short_task;
    }
    if (options.expected_turns_hint !== undefined) {
      this.shortInputs.expected_turns_hint = options.expected_turns_hint;
    }

    let l1: Layer1RouteResult;
    if (options.precomputed_l1) {
      l1 = options.precomputed_l1;
    } else if (options.l1_override) {
      l1 = layer1FromOverride(options.l1_override);
    } else {
      l1 = await this.engine.layer1.routeAsync(prompt, {});
    }
    const ml = l1.signal;

    this.stepCount += 1;
    const turnIndex = this.stepCount;
    const promptPrefixTokens = this.sm.liveContextTokens + tel.tokens_in;
    const warmCache = this.cacheHitStreak > 0 && this.sm.activeMainTier !== null;
    const shortOut = evaluateOctoShortSessionRuleV1(turnIndex, promptPrefixTokens, warmCache, this.shortInputs);
    this.lastShortOutcome = shortOut;

    const tL3 = performance.now();
    const ctxBeforeL3 = this.sm.liveContextTokens;
    let l3Action: ContextAction = "keep";
    let l3CompUsd = 0;
    let l3CacheInvalidated = false;
    let l3ForceSubagent = false;

    if (this.enableLayer3) {
      const deltas = this.recentTurnDeltas.toArray();
      const avgDelta = deltas.length ? Math.floor(deltas.reduce((a, b) => a + b, 0) / deltas.length) : Math.max(3500, tel.tokens_in + tel.tokens_out);

      const curTier = this.sm.activeMainTier ?? ml.tier;
      const [curInR, curOutR] = STANDARD_3TIER_RATES[curTier] ?? [3, 15];
      const dynProfile: PricingProfile = {
        name: `tier_${curTier}_200k_cliff`,
        p_in: curInR,
        p_out: curOutR,
        alpha: 0.1,
        beta: 1.25,
        c_cliff: this.cliffTokens,
        cliff_in_mult: 2,
        cliff_out_mult: 1.5,
        subagent_p_in: STANDARD_3TIER_RATES[0]![0],
        subagent_p_out: STANDARD_3TIER_RATES[0]![1],
        static_sys_tokens: 4000,
      };

      const [action] = this.engine.contextPolicy.decide(
        {
          context_tokens: ctxBeforeL3,
          tool_output_tokens: Math.min(this.toolOutputTokens, ctxBeforeL3),
          maskable_tool_tokens: Math.min(this.maskableToolTokens, this.toolOutputTokens, ctxBeforeL3),
          stale_turn_ratio: options.stale_turn_ratio ?? 0.1,
          topic_similarity_drop: options.topic_similarity_drop ?? 0.1,
          estimated_remaining_turns: options.remaining_turns_est ?? 12,
          cache_hit_streak: this.cacheHitStreak,
          upcoming_tool_tokens: options.upcoming_tool_tokens ?? 0,
          turns_since_last_action: this.turnsSinceL3Action,
          avg_new_tokens_per_turn: avgDelta,
          avg_out_tokens_per_turn: Math.max(500, tel.tokens_out),
        },
        dynProfile,
      );
      l3Action = action;

      if (l3Action === "keep" && ctxBeforeL3 + tel.tokens_in > Math.floor(0.95 * this.cliffTokens)) {
        l3Action = "compact_summarize";
      }

      if (l3Action === "mask_old_tool_outputs" && this.maskableToolTokens > 0) {
        const stripped = Math.min(this.maskableToolTokens, Math.max(0, ctxBeforeL3 - 8000));
        this.sm.liveContextTokens = Math.max(8000, ctxBeforeL3 - stripped);
        this.toolOutputTokens = Math.max(0, this.toolOutputTokens - stripped);
        this.maskableToolTokens = 0;
        l3CacheInvalidated = true;
        this.turnsSinceL3Action = 0;
        this.cacheHitStreak = 0;
      } else if (l3Action === "compact_summarize") {
        const [cost, cNew] = compactionCallCost(ctxBeforeL3, dynProfile, 0.15, true, this.compactSummaryTokens);
        l3CompUsd = cost;
        this.sm.liveContextTokens = cNew;
        this.toolOutputTokens = Math.floor(cNew * 0.15);
        this.maskableToolTokens = 0;
        l3CacheInvalidated = true;
        this.turnsSinceL3Action = 0;
        this.cacheHitStreak = 0;
      } else if (l3Action === "drop_stale_reset") {
        this.sm.liveContextTokens = 2500;
        this.toolOutputTokens = 400;
        this.maskableToolTokens = 0;
        l3CacheInvalidated = true;
        this.turnsSinceL3Action = 0;
        this.cacheHitStreak = 0;
      } else if (l3Action === "branch_fresh_subagent") {
        if (ml.tier === 0 || ml.exec_mode === 1) {
          l3ForceSubagent = true;
          this.turnsSinceL3Action = 0;
        } else {
          l3Action = "keep";
          this.turnsSinceL3Action += 1;
        }
      } else {
        this.turnsSinceL3Action += 1;
      }
    }
    const l3Ms = performance.now() - tL3;
    const ctxAfterL3 = this.sm.liveContextTokens;

    const tL2 = performance.now();
    let mlForL2: MLRouterSignal = ml;
    if (this.l2Mode !== "passthrough_pure" && l3ForceSubagent && ml.exec_mode !== 1) {
      mlForL2 = { ...ml, tier: 0, exec_mode: 1 };
    }

    let dec;
    if (!this.enableLayer2) {
      dec = this.sm.step(tel, { ...mlForL2, tier: 0, effort: 0, exec_mode: 0 });
    } else if (this.l2Mode === "passthrough_pure") {
      dec = this.sm.stepPassthroughPure(tel, ml);
    } else if (this.l2Mode === "passthrough") {
      dec = this.sm.stepPassthrough(tel, mlForL2, shortOut);
    } else if (this.l2Mode === "ladder_no_model") {
      const ladderMl: MLRouterSignal = this.ladderNoModelKeepL1ExecMode ? { ...LADDER_NO_MODEL_ML, exec_mode: ml.exec_mode } : LADDER_NO_MODEL_ML;
      dec = this.sm.step(tel, ladderMl, shortOut);
    } else {
      dec = this.sm.step(tel, mlForL2, shortOut);
    }
    const l2Ms = performance.now() - tL2;

    let cachedPref = dec.cached_prefix_tokens;
    let uncachedIn = dec.uncached_input_tokens;
    let cacheMiss = dec.cache_miss;
    if (l3CacheInvalidated && !dec.use_subagent && !dec.cache_miss) {
      uncachedIn = ctxAfterL3 + tel.tokens_in;
      cachedPref = 0;
      cacheMiss = true;
    }

    const warmForCost = !cacheMiss && cachedPref > 0;
    const costCacheOpts = {
      cache_write_enabled: shortOut.cache_write_enabled,
      cache_write_multiplier: shortOut.cache_write_multiplier,
      warm_cache: warmForCost,
    };
    const [mainUsd, crossedCliff] = computeCliffAwareCostUsd(
      dec.tier,
      cachedPref,
      uncachedIn,
      dec.output_tokens,
      dec.reasoning_tokens,
      STANDARD_3TIER_RATES,
      0.1,
      this.cliffTokens,
      2.0,
      1.5,
      costCacheOpts,
    );

    let l2CompUsd = 0;
    if (dec.compaction_triggered) {
      const [cUsd] = computeCliffAwareCostUsd(
        dec.compaction_summarizer_tier,
        dec.compaction_cost_tokens_cached,
        dec.compaction_cost_tokens_uncached,
        dec.compaction_cost_tokens_out,
        0,
        STANDARD_3TIER_RATES,
        0.1,
        this.cliffTokens,
        2.0,
        1.5,
        costCacheOpts,
      );
      l2CompUsd = cUsd;
      this.toolOutputTokens = Math.floor(dec.live_context_after * 0.2);
      this.maskableToolTokens = 0;
      this.turnsSinceL3Action = 0;
    }

    const totalStepUsd = mainUsd + l2CompUsd + l3CompUsd;
    const mainStepUsd = dec.use_subagent ? 0 : mainUsd;
    const subagentStepUsd = dec.use_subagent ? mainUsd : 0;
    const l3CostUsd = roundUsd6(l3CompUsd);
    const mainCostUsd = roundUsd6(mainStepUsd);
    const l2CostUsd = roundUsd6(l2CompUsd);
    const subCostUsd = roundUsd6(subagentStepUsd);
    const stepCostUsd = mainCostUsd + l2CostUsd + subCostUsd + l3CostUsd;

    const [baselineUsd] = computeCliffAwareCostUsd(
      2,
      0,
      dec.live_context_after,
      dec.output_tokens,
      dec.reasoning_tokens,
      STANDARD_3TIER_RATES,
      1.0,
      this.cliffTokens,
      2.0,
      1.5,
      costCacheOpts,
    );

    if (!dec.use_subagent) {
      const addedTool = Math.floor(tel.tokens_in * 0.78);
      this.maskableToolTokens += Math.floor(this.toolOutputTokens * 0.3);
      this.toolOutputTokens = Math.min(dec.live_context_after, this.toolOutputTokens + addedTool);
      this.maskableToolTokens = Math.min(this.maskableToolTokens, Math.floor(this.toolOutputTokens * 0.8));
      this.recentTurnDeltas.push(tel.tokens_in + tel.tokens_out);
      if (!cacheMiss) {
        this.cacheHitStreak += 1;
        this.cacheHits += 1;
      } else {
        this.cacheHitStreak = 0;
        this.cacheMisses += 1;
      }
    }

    this.totalCostUsd += totalStepUsd;
    this.baselineCostUsd += baselineUsd;
    if (crossedCliff) {
      this.cliffCrossings += 1;
    }

    const unified: UnifiedStepDecision = {
      step_idx: tel.step_idx,
      l1_model_used: l1.model_used,
      l1_lang_hint: l1.language.hint,
      l1_tier: TIERS[ml.tier]!,
      l1_effort: EFFORTS[ml.effort]!,
      l1_exec_mode: EXEC_MODES[ml.exec_mode]!,
      l1_probabilities: { low: ml.p_low, mid: ml.p_mid, high: ml.p_high },
      context_action: l3Action,
      context_tokens_before_l3: ctxBeforeL3,
      context_tokens_after_l3: ctxAfterL3,
      l3_compaction_cost_usd: l3CostUsd,
      main_step_cost_usd: mainCostUsd,
      l2_compaction_cost_usd: l2CostUsd,
      subagent_step_cost_usd: subCostUsd,
      l3_cache_invalidated: l3CacheInvalidated,
      cache_source_tier: this.sm.lastCacheSourceTier(),
      rung: dec.rung,
      tier: dec.tier,
      tier_name: TIERS[dec.tier]!,
      effort: EFFORTS[dec.effort]!,
      use_subagent: dec.use_subagent,
      recommend_swarm: dec.recommend_swarm,
      escalated_from: dec.escalated_from,
      escalation_reasons: dec.escalation_reasons,
      l2_compaction_handoff: dec.compaction_triggered,
      cache_miss: cacheMiss,
      cached_prefix_tokens: cachedPref,
      uncached_input_tokens: uncachedIn,
      output_tokens: dec.output_tokens,
      reasoning_tokens: dec.reasoning_tokens,
      total_input_tokens: cachedPref + uncachedIn,
      crossed_200k_cliff: crossedCliff,
      step_cost_usd: stepCostUsd,
      live_context_after: dec.live_context_after,
      l1_ms: l1.l1_ms,
      l2_ms: l2Ms,
      l3_ms: l3Ms,
      total_decision_ms: l1.l1_ms + l2Ms + l3Ms,
      cache_write_enabled: shortOut.cache_write_enabled,
      cache_ttl: shortOut.cache_ttl,
      min_cache_prefix_tokens: shortOut.min_cache_prefix_tokens,
      cache_write_multiplier: shortOut.cache_write_multiplier,
      n_star_cache: shortOut.n_star_cache,
      short_session_rule: shortOut.rule_version,
      declared_short: shortOut.declared_short,
      short_1h: shortOut.short_1h,
    };
    this.steps.push(unified);
    while (this.steps.length > MAX_STEP_DECISIONS) {
      this.steps.shift();
    }
    return unified;
  }

  telemetry(): SessionTelemetrySummary {
    const rungDist: Record<string, number> = {};
    for (const s of this.steps) {
      const key = Rung[s.rung] ?? String(s.rung);
      rungDist[key] = (rungDist[key] ?? 0) + 1;
    }
    const denom = this.cacheHits + this.cacheMisses;
    const short = this.lastShortOutcome;
    return {
      session_id: this.sessionId,
      step_count: this.stepCount,
      total_cost_usd: this.totalCostUsd,
      baseline_cost_usd: this.baselineCostUsd,
      net_savings_pct: this.baselineCostUsd > 0 ? ((this.baselineCostUsd - this.totalCostUsd) / this.baselineCostUsd) * 100 : 0,
      cache_hits: this.cacheHits,
      cache_misses: this.cacheMisses,
      cache_hit_rate: denom > 0 ? this.cacheHits / denom : 0,
      cliff_crossings: this.cliffCrossings,
      rung_distribution: rungDist,
      steps: this.steps,
      live_context_tokens: this.sm.liveContextTokens,
      enable_layer2: this.enableLayer2,
      enable_layer3: this.enableLayer3,
      ...(short
        ? {
            cache_write_enabled: short.cache_write_enabled,
            cache_ttl: short.cache_ttl,
            min_cache_prefix_tokens: short.min_cache_prefix_tokens,
            cache_write_multiplier: short.cache_write_multiplier,
            n_star_cache: short.n_star_cache,
            short_session_rule: short.rule_version,
          }
        : {}),
    };
  }
}

export class OctoCompositionEngine {
  readonly layer1: Layer1Router;
  readonly contextPolicy = getDefaultContextPolicy();
  private readonly sessions = new BoundedMap<string, UnifiedOctoSession>(MAX_ENGINE_SESSIONS);

  constructor(modelsDir?: string) {
    this.layer1 = new Layer1Router(modelsDir ?? process.env.OCTO_ML_MODELS_DIR);
  }

  newSession(
    sessionId: string = randomUUID(),
    initialContextTokens = 3500,
    enableLayer2 = true,
    enableLayer3 = true,
    sessionOpts: {
      l2_mode?: L2Mode;
      cache_switch_policy?: CacheSwitchPolicy;
      cache_ttl_steps?: number;
      ladder_no_model_keep_l1_exec_mode?: boolean;
    } = {},
  ): UnifiedOctoSession {
    const s = new UnifiedOctoSession(
      this,
      sessionId,
      initialContextTokens,
      enableLayer2,
      enableLayer3,
      sessionOpts.l2_mode ?? "ladder",
      sessionOpts.cache_switch_policy ?? "lose_on_switch",
      sessionOpts.cache_ttl_steps ?? DEFAULT_CACHE_TTL_STEPS,
      sessionOpts.ladder_no_model_keep_l1_exec_mode ?? false,
    );
    this.sessions.set(sessionId, s);
    return s;
  }

  getSession(sessionId: string): UnifiedOctoSession | undefined {
    return this.sessions.get(sessionId);
  }

  sessionTelemetry(sessionId: string): SessionTelemetrySummary | null {
    const s = this.sessions.get(sessionId);
    return s ? s.telemetry() : null;
  }
}

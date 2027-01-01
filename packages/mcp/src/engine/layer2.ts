import type { CacheSwitchPolicy } from "../eval-modes.js";
import type { MLRouterSignal, StepDecision, StepTelemetry } from "./types.js";
import { Rung } from "./types.js";
import { adjustRungForTier, stickyResolveTier, type ShortSessionOutcome } from "./shortSession.js";

export function rungFromL1Direct(ml: MLRouterSignal): Rung {
  if (ml.tier === 2) {
    return Rung.FRONTIER_HIGH;
  }
  if (ml.tier === 1) {
    return Rung.STRONG_MED;
  }
  if (ml.effort >= 2) {
    return Rung.LOW_HIGH;
  }
  if (ml.effort >= 1) {
    return Rung.LOW_MED;
  }
  return Rung.LOW_LOW;
}

interface TierCacheEntry {
  last_step_idx: number;
  cached_prefix_tokens: number;
}

export interface CircuitBreakerConfig {
  consec_fail_to_strong: number;
  consec_fail_to_frontier: number;
  consec_fail_on_strong_to_frontier: number;
  weak_reasoning_burn_tokens: number;
  weak_burn_min_failures: number;
  weak_burn_min_no_progress: number;
  services_to_strong: number;
  services_to_frontier: number;
  files_to_strong: number;
  files_to_frontier: number;
  tool_thrash_to_strong: number;
  tool_thrash_to_frontier: number;
  p_mid_to_strong: number;
  p_mid_to_frontier: number;
  enable_circuit_breakers: boolean;
  enable_subagent_offload: boolean;
  enable_compaction_handoff: boolean;
}

export const DEFAULT_CIRCUIT_BREAKER: CircuitBreakerConfig = {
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
};

export interface CompactionConfig {
  handoff_threshold_tokens: number;
  handoff_brief_tokens: number;
  summary_prompt_tokens: number;
  subagent_fresh_input_cap: number;
  subagent_summary_return: number;
  context_rot_start_tokens: number;
  context_rot_ceiling_tokens: number;
  context_rot_max_penalty: number;
}

export const DEFAULT_COMPACTION: CompactionConfig = {
  handoff_threshold_tokens: 30_000,
  handoff_brief_tokens: 2_200,
  summary_prompt_tokens: 500,
  subagent_fresh_input_cap: 2_500,
  subagent_summary_return: 250,
  context_rot_start_tokens: 80_000,
  context_rot_ceiling_tokens: 300_000,
  context_rot_max_penalty: 0.14,
};

export const RUNG_SPEC: Record<Rung, readonly [number, number, string]> = {
  [Rung.LOW_LOW]: [0, 0, "low+low"],
  [Rung.LOW_MED]: [0, 1, "low+med"],
  [Rung.LOW_HIGH]: [0, 2, "low+high"],
  [Rung.STRONG_MED]: [1, 1, "strong+med"],
  [Rung.FRONTIER_HIGH]: [2, 2, "frontier+high"],
};

export function contextRotPenalty(liveContextTokens: number, sensitivity: number, cfg: CompactionConfig): number {
  if (liveContextTokens <= cfg.context_rot_start_tokens || sensitivity <= 0) {
    return 0;
  }
  const frac = Math.min(1, (liveContextTokens - cfg.context_rot_start_tokens) / Math.max(1, cfg.context_rot_ceiling_tokens - cfg.context_rot_start_tokens));
  return cfg.context_rot_max_penalty * sensitivity * frac;
}

export class EscalationLadderStateMachine {
  readonly cb: CircuitBreakerConfig;
  readonly comp: CompactionConfig;
  currentRung: Rung = Rung.LOW_LOW;
  activeMainTier: number | null = null;
  liveContextTokens: number;
  weakReasoningBurnNoProgress = 0;
  failuresSinceStrong = 0;
  cacheSwitchPolicy: CacheSwitchPolicy = "lose_on_switch";
  cacheTtlSteps = 50;
  private readonly tierCacheBook = new Map<number, TierCacheEntry>();
  private cacheSourceTier: number | null = null;

  constructor(cbCfg: CircuitBreakerConfig = DEFAULT_CIRCUIT_BREAKER, compCfg: CompactionConfig = DEFAULT_COMPACTION, initialContextTokens = 3500) {
    this.cb = cbCfg;
    this.comp = compCfg;
    this.liveContextTokens = initialContextTokens;
  }

  lastCacheSourceTier(): number | null {
    return this.cacheSourceTier;
  }

  private proposeRung(tel: StepTelemetry, ml: MLRouterSignal): [Rung, string[]] {
    let proposed = this.currentRung;
    const reasons: string[] = [];

    if (ml.tier === 2) {
      if (ml.p_mid < this.cb.p_mid_to_frontier) {
        if (proposed < Rung.FRONTIER_HIGH) {
          proposed = Rung.FRONTIER_HIGH;
          reasons.push("ml_tier_high_low_pmid");
        }
      } else if (proposed < Rung.STRONG_MED) {
        proposed = Rung.STRONG_MED;
        reasons.push("ml_tier_high");
      }
    } else if (ml.effort === 2 || ml.p_mid < this.cb.p_mid_to_strong) {
      if (proposed < Rung.STRONG_MED) {
        proposed = Rung.STRONG_MED;
        reasons.push("ml_high_effort_or_low_pmid");
      }
    } else if (ml.tier === 1) {
      if (ml.effort >= 1 && proposed < Rung.LOW_MED) {
        proposed = Rung.LOW_MED;
        reasons.push("ml_mid_step_to_low_med");
      } else if (ml.effort >= 1 && tel.consecutive_test_failures >= 1 && proposed < Rung.LOW_HIGH) {
        proposed = Rung.LOW_HIGH;
        reasons.push("ml_mid_plus_single_fail_to_low_high");
      }
    }

    if (this.cb.enable_circuit_breakers) {
      if (tel.consecutive_test_failures >= this.cb.consec_fail_to_frontier) {
        if (proposed < Rung.FRONTIER_HIGH) {
          proposed = Rung.FRONTIER_HIGH;
          reasons.push(`cb_consec_fail>=${this.cb.consec_fail_to_frontier}`);
        }
      } else if (tel.consecutive_test_failures >= this.cb.consec_fail_to_strong) {
        if (proposed < Rung.STRONG_MED) {
          proposed = Rung.STRONG_MED;
          reasons.push(`cb_consec_fail>=${this.cb.consec_fail_to_strong}`);
        } else if (
          this.currentRung === Rung.STRONG_MED &&
          this.failuresSinceStrong >= this.cb.consec_fail_on_strong_to_frontier &&
          proposed < Rung.FRONTIER_HIGH
        ) {
          proposed = Rung.FRONTIER_HIGH;
          reasons.push("cb_strong_still_failing");
        }
      }

      if (
        this.currentRung <= Rung.LOW_HIGH &&
        this.weakReasoningBurnNoProgress >= this.cb.weak_reasoning_burn_tokens &&
        (tel.consecutive_test_failures >= this.cb.weak_burn_min_failures || tel.tool_calls_without_progress >= this.cb.weak_burn_min_no_progress)
      ) {
        if (proposed < Rung.STRONG_MED) {
          proposed = Rung.STRONG_MED;
          reasons.push("cb_weak_reasoning_burn");
        }
      }

      if (tel.services_touched_count >= this.cb.services_to_frontier) {
        if (proposed < Rung.FRONTIER_HIGH) {
          proposed = Rung.FRONTIER_HIGH;
          reasons.push(`cb_services>=${this.cb.services_to_frontier}`);
        }
      } else if (tel.services_touched_count >= this.cb.services_to_strong) {
        if (proposed < Rung.STRONG_MED) {
          proposed = Rung.STRONG_MED;
          reasons.push(`cb_services>=${this.cb.services_to_strong}`);
        }
      }

      if (tel.files_touched_count >= this.cb.files_to_frontier) {
        if (proposed < Rung.FRONTIER_HIGH) {
          proposed = Rung.FRONTIER_HIGH;
          reasons.push(`cb_files>=${this.cb.files_to_frontier}`);
        }
      } else if (tel.files_touched_count >= this.cb.files_to_strong) {
        if (proposed < Rung.STRONG_MED) {
          proposed = Rung.STRONG_MED;
          reasons.push(`cb_files>=${this.cb.files_to_strong}`);
        }
      }

      if (tel.tool_calls_without_progress >= this.cb.tool_thrash_to_frontier) {
        if (proposed < Rung.FRONTIER_HIGH) {
          proposed = Rung.FRONTIER_HIGH;
          reasons.push(`cb_tool_thrash>=${this.cb.tool_thrash_to_frontier}`);
        }
      } else if (tel.tool_calls_without_progress >= this.cb.tool_thrash_to_strong) {
        if (proposed < Rung.STRONG_MED) {
          proposed = Rung.STRONG_MED;
          reasons.push(`cb_tool_thrash>=${this.cb.tool_thrash_to_strong}`);
        }
      }
    }

    if (proposed < this.currentRung) {
      proposed = this.currentRung;
    }
    return [proposed, reasons];
  }

  step(tel: StepTelemetry, ml: MLRouterSignal, short?: ShortSessionOutcome): StepDecision {
    const ctxBefore = this.liveContextTokens;

    if (this.cb.enable_subagent_offload && ml.exec_mode === 1 && ml.tier === 0) {
      const subRung = Rung.LOW_LOW;
      const [subTier, subEff] = RUNG_SPEC[subRung];
      const freshIn = Math.min(tel.tokens_in, this.comp.subagent_fresh_input_cap);
      const subReas = tel.reasoning_tokens_by_rung[subRung] ?? 0;
      this.liveContextTokens = ctxBefore + this.comp.subagent_summary_return;
      const dec: StepDecision = {
        step_idx: tel.step_idx,
        rung: subRung,
        tier: subTier,
        effort: subEff,
        use_subagent: true,
        recommend_swarm: false,
        escalated_from: null,
        escalation_reasons: [],
        is_weak_to_strong_jump: false,
        compaction_triggered: false,
        compacted_from_tokens: 0,
        compacted_to_tokens: 0,
        cache_miss: false,
        live_context_before: ctxBefore,
        live_context_after: this.liveContextTokens,
        cached_prefix_tokens: 0,
        uncached_input_tokens: freshIn,
        output_tokens: tel.tokens_out + this.comp.subagent_summary_return,
        reasoning_tokens: subReas,
        compaction_cost_tokens_cached: 0,
        compaction_cost_tokens_uncached: 0,
        compaction_cost_tokens_out: 0,
        compaction_summarizer_tier: 0,
      };
      return dec;
    }

    const prevRung = this.currentRung;
    const [proposedRung, reasons] = this.proposeRung(tel, ml);
    let newRung: Rung = proposedRung;
    const [proposedTier] = RUNG_SPEC[newRung];
    if (short) {
      const sticky = stickyResolveTier(ml.tier, this.activeMainTier, proposedTier, short);
      newRung = adjustRungForTier(sticky, newRung);
    }
    const [newTier, newEff] = RUNG_SPEC[newRung];
    const escalatedFrom = newRung > prevRung ? prevRung : null;
    const isWeakToStrong = prevRung <= Rung.LOW_HIGH && newRung >= Rung.STRONG_MED;

    const tierChanged = this.activeMainTier !== null && newTier !== this.activeMainTier;
    if (this.activeMainTier !== null && this.cacheSwitchPolicy === "keep_previous_within_ttl") {
      this.tierCacheBook.set(this.activeMainTier, {
        last_step_idx: tel.step_idx,
        cached_prefix_tokens: ctxBefore,
      });
    }

    let compactionTriggered = false;
    let compactedFrom = 0;
    let compactedTo = 0;
    let compCached = 0;
    let compUncached = 0;
    let compOut = 0;
    let compTier = 0;

    let cacheMiss: boolean;
    let cachedPrefix: number;
    let uncachedIn: number;
    let ctxAfter: number;

    if (tierChanged && this.cb.enable_compaction_handoff && ctxBefore > this.comp.handoff_threshold_tokens) {
      compactionTriggered = true;
      compactedFrom = ctxBefore;
      compactedTo = this.comp.handoff_brief_tokens;
      compTier = this.activeMainTier ?? 0;
      compCached = ctxBefore;
      compUncached = this.comp.summary_prompt_tokens;
      compOut = this.comp.handoff_brief_tokens;
      cacheMiss = true;
      cachedPrefix = 0;
      uncachedIn = compactedTo + tel.tokens_in;
      ctxAfter = uncachedIn + tel.tokens_out;
    } else if (tierChanged) {
      const kept = this.tryKeepCacheOnTierSwitch(newTier, tel.step_idx, tel.tokens_in, tel.tokens_out);
      if (kept) {
        ({ cacheMiss, cachedPrefix, uncachedIn, ctxAfter } = kept);
      } else {
        cacheMiss = true;
        cachedPrefix = 0;
        uncachedIn = ctxBefore + tel.tokens_in;
        ctxAfter = uncachedIn + tel.tokens_out;
        this.cacheSourceTier = null;
      }
    } else if (this.activeMainTier === null) {
      cacheMiss = false;
      cachedPrefix = 0;
      uncachedIn = ctxBefore + tel.tokens_in;
      ctxAfter = ctxBefore + tel.tokens_in + tel.tokens_out;
    } else {
      cacheMiss = false;
      cachedPrefix = ctxBefore;
      uncachedIn = tel.tokens_in;
      ctxAfter = ctxBefore + tel.tokens_in + tel.tokens_out;
      this.cacheSourceTier = this.activeMainTier;
    }

    const reasToks = tel.reasoning_tokens_by_rung[newRung] ?? 0;

    this.currentRung = newRung;
    this.activeMainTier = newTier;
    this.liveContextTokens = ctxAfter;

    if (newRung <= Rung.LOW_HIGH) {
      if (tel.consecutive_test_failures > 0 || tel.tool_calls_without_progress >= 2) {
        this.weakReasoningBurnNoProgress += reasToks;
      } else {
        this.weakReasoningBurnNoProgress = 0;
      }
    } else {
      this.weakReasoningBurnNoProgress = 0;
      if (newRung === Rung.STRONG_MED) {
        if (tel.consecutive_test_failures > 0) {
          this.failuresSinceStrong += 1;
        } else {
          this.failuresSinceStrong = 0;
        }
      }
    }

    const dec: StepDecision = {
      step_idx: tel.step_idx,
      rung: newRung,
      tier: newTier,
      effort: newEff,
      use_subagent: false,
      recommend_swarm: ml.exec_mode === 2,
      escalated_from: escalatedFrom,
      escalation_reasons: reasons,
      is_weak_to_strong_jump: isWeakToStrong,
      compaction_triggered: compactionTriggered,
      compacted_from_tokens: compactedFrom,
      compacted_to_tokens: compactedTo,
      cache_miss: cacheMiss,
      live_context_before: ctxBefore,
      live_context_after: ctxAfter,
      cached_prefix_tokens: cachedPrefix,
      uncached_input_tokens: uncachedIn,
      output_tokens: tel.tokens_out,
      reasoning_tokens: reasToks,
      compaction_cost_tokens_cached: compCached,
      compaction_cost_tokens_uncached: compUncached,
      compaction_cost_tokens_out: compOut,
      compaction_summarizer_tier: compTier,
    };
    return dec;
  }

  stepPassthroughPure(tel: StepTelemetry, ml: MLRouterSignal): StepDecision {
    return this.stepPassthrough(tel, ml, undefined, { pure: true });
  }

  stepPassthrough(tel: StepTelemetry, ml: MLRouterSignal, short?: ShortSessionOutcome, opts?: { pure?: boolean }): StepDecision {
    const pure = opts?.pure === true;
    const ctxBefore = this.liveContextTokens;

    if (!pure && this.cb.enable_subagent_offload && ml.exec_mode === 1 && ml.tier === 0) {
      return this.stepSubagentOnly(tel, ctxBefore);
    }

    let newRung = rungFromL1Direct(ml);
    let newTier: number;
    let newEff: number;
    if (pure) {
      newTier = ml.tier;
      newEff = ml.effort;
    } else {
      const [proposedTier] = RUNG_SPEC[newRung];
      if (short) {
        const sticky = stickyResolveTier(ml.tier, this.activeMainTier, proposedTier, short);
        newRung = adjustRungForTier(sticky, newRung);
      }
      [newTier, newEff] = RUNG_SPEC[newRung];
    }
    const prevRung = this.currentRung;
    const escalatedFrom = newRung > prevRung ? prevRung : null;
    const isWeakToStrong = prevRung <= Rung.LOW_HIGH && newRung >= Rung.STRONG_MED;

    const tierChanged = this.activeMainTier !== null && newTier !== this.activeMainTier;
    if (this.activeMainTier !== null && this.cacheSwitchPolicy === "keep_previous_within_ttl") {
      this.tierCacheBook.set(this.activeMainTier, {
        last_step_idx: tel.step_idx,
        cached_prefix_tokens: ctxBefore,
      });
    }

    let cacheMiss: boolean;
    let cachedPrefix: number;
    let uncachedIn: number;
    let ctxAfter: number;
    if (tierChanged) {
      const kept = this.tryKeepCacheOnTierSwitch(newTier, tel.step_idx, tel.tokens_in, tel.tokens_out);
      if (kept) {
        ({ cacheMiss, cachedPrefix, uncachedIn, ctxAfter } = kept);
      } else {
        cacheMiss = true;
        cachedPrefix = 0;
        uncachedIn = ctxBefore + tel.tokens_in;
        ctxAfter = uncachedIn + tel.tokens_out;
        this.cacheSourceTier = null;
      }
    } else if (this.activeMainTier === null) {
      cacheMiss = false;
      cachedPrefix = 0;
      uncachedIn = ctxBefore + tel.tokens_in;
      ctxAfter = ctxBefore + tel.tokens_in + tel.tokens_out;
      this.cacheSourceTier = null;
    } else {
      cacheMiss = false;
      cachedPrefix = ctxBefore;
      uncachedIn = tel.tokens_in;
      ctxAfter = ctxBefore + tel.tokens_in + tel.tokens_out;
      this.cacheSourceTier = this.activeMainTier;
    }

    const reasToks = tel.reasoning_tokens_by_rung[newRung] ?? 0;
    this.currentRung = newRung;
    this.activeMainTier = newTier;
    this.liveContextTokens = ctxAfter;

    return {
      step_idx: tel.step_idx,
      rung: newRung,
      tier: newTier,
      effort: newEff,
      use_subagent: false,
      recommend_swarm: ml.exec_mode === 2,
      escalated_from: escalatedFrom,
      escalation_reasons: [],
      is_weak_to_strong_jump: isWeakToStrong,
      compaction_triggered: false,
      compacted_from_tokens: 0,
      compacted_to_tokens: 0,
      cache_miss: cacheMiss,
      live_context_before: ctxBefore,
      live_context_after: ctxAfter,
      cached_prefix_tokens: cachedPrefix,
      uncached_input_tokens: uncachedIn,
      output_tokens: tel.tokens_out,
      reasoning_tokens: reasToks,
      compaction_cost_tokens_cached: 0,
      compaction_cost_tokens_uncached: 0,
      compaction_cost_tokens_out: 0,
      compaction_summarizer_tier: 0,
    };
  }

  private stepSubagentOnly(tel: StepTelemetry, ctxBefore: number): StepDecision {
    const subRung = Rung.LOW_LOW;
    const [subTier, subEff] = RUNG_SPEC[subRung];
    const freshIn = Math.min(tel.tokens_in, this.comp.subagent_fresh_input_cap);
    const subReas = tel.reasoning_tokens_by_rung[subRung] ?? 0;
    this.liveContextTokens = ctxBefore + this.comp.subagent_summary_return;
    this.cacheSourceTier = null;
    return {
      step_idx: tel.step_idx,
      rung: subRung,
      tier: subTier,
      effort: subEff,
      use_subagent: true,
      recommend_swarm: false,
      escalated_from: null,
      escalation_reasons: [],
      is_weak_to_strong_jump: false,
      compaction_triggered: false,
      compacted_from_tokens: 0,
      compacted_to_tokens: 0,
      cache_miss: false,
      live_context_before: ctxBefore,
      live_context_after: this.liveContextTokens,
      cached_prefix_tokens: 0,
      uncached_input_tokens: freshIn,
      output_tokens: tel.tokens_out + this.comp.subagent_summary_return,
      reasoning_tokens: subReas,
      compaction_cost_tokens_cached: 0,
      compaction_cost_tokens_uncached: 0,
      compaction_cost_tokens_out: 0,
      compaction_summarizer_tier: 0,
    };
  }

  private tryKeepCacheOnTierSwitch(
    newTier: number,
    stepIdx: number,
    tokensIn: number,
    tokensOut: number,
  ): { cacheMiss: boolean; cachedPrefix: number; uncachedIn: number; ctxAfter: number } | null {
    if (this.cacheSwitchPolicy !== "keep_previous_within_ttl") {
      return null;
    }
    const entry = this.tierCacheBook.get(newTier);
    if (!entry || stepIdx - entry.last_step_idx > this.cacheTtlSteps) {
      return null;
    }
    this.cacheSourceTier = newTier;
    return {
      cacheMiss: false,
      cachedPrefix: entry.cached_prefix_tokens,
      uncachedIn: tokensIn,
      ctxAfter: entry.cached_prefix_tokens + tokensIn + tokensOut,
    };
  }
}

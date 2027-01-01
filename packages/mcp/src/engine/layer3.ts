import { FastMultinomialClassifier, loadClassifierWeights } from "./classifier.js";
import {
  PROFILES,
  clampRemainingTurns,
  compactionCallCost,
  contextRotRetention,
  futureCostBranchSubagent,
  futureCostCompact,
  futureCostKeep,
  futureCostMaskObservations,
  sessionToFeatures,
  type PricingProfile,
} from "./economics.js";
import { evaluateOctoShortSessionRuleV1, shortSessionInputsFromPartial, shortSessionPromptPrefixTokens } from "./shortSession.js";
import type { ContextAction, ContextManageResult, SessionStateInput } from "./types.js";

let defaultPolicy: OctoHybridContextPolicy | undefined;

export class OctoHybridContextPolicy {
  constructor(
    readonly classifier: FastMultinomialClassifier,
    readonly defaultProfile: PricingProfile = PROFILES.frontier_200k_cliff!,
  ) {}

  decide(s: SessionStateInput, profile?: PricingProfile): [ContextAction, Record<string, number>] {
    const p = profile ?? this.defaultProfile;
    const features = sessionToFeatures(s, p);
    const probs = this.classifier.predictProba(features);

    if (s.topic_similarity_drop >= 0.65 && s.context_tokens >= 25_000 && s.stale_turn_ratio >= 0.25) {
      return ["drop_stale_reset", { reason_code: 1.0, p_reset: probs[4] ?? 0 }];
    }

    if (s.upcoming_tool_tokens >= 10_000 && s.estimated_remaining_turns >= 2) {
      const r = Math.max(2, s.estimated_remaining_turns);
      const avgNew = s.avg_new_tokens_per_turn ?? 4500;
      const avgOut = s.avg_out_tokens_per_turn ?? 900;
      const cSub = futureCostBranchSubagent(s.context_tokens, s.upcoming_tool_tokens, r, avgNew, avgOut, p);
      const cDirect = futureCostKeep(s.context_tokens + s.upcoming_tool_tokens, r - 1, avgNew, avgOut, p) + (p.p_in / 1e6) * p.beta * s.upcoming_tool_tokens;
      if (cSub < cDirect) {
        return ["branch_fresh_subagent", { reason_code: 2.0, p_sub: probs[3] ?? 0 }];
      }
    }

    const r = clampRemainingTurns(s.estimated_remaining_turns);
    const avgNew = s.avg_new_tokens_per_turn ?? 4500;
    const avgOut = s.avg_out_tokens_per_turn ?? 900;
    const cKeep = futureCostKeep(s.context_tokens, r, avgNew, avgOut, p);

    const approachingCliff = s.context_tokens + avgNew * 2 >= Math.floor(0.88 * p.c_cliff);
    const rotNow = contextRotRetention(s.context_tokens, s.stale_turn_ratio, s.tool_output_tokens / Math.max(1, s.context_tokens));
    const turnsSince = s.turns_since_last_action ?? 0;

    const canMask = s.maskable_tool_tokens >= 18_000 && (turnsSince >= 5 || approachingCliff) && r >= 4;
    const cMask = canMask ? futureCostMaskObservations(s.context_tokens, s.maskable_tool_tokens, r, avgNew, avgOut, p) : Number.POSITIVE_INFINITY;

    const canCompact = s.context_tokens >= 60_000 && (turnsSince >= 6 || approachingCliff || rotNow < 0.78) && (r >= 5 || approachingCliff);
    const cComp = canCompact ? futureCostCompact(s.context_tokens, r, avgNew, avgOut, p, true) : Number.POSITIVE_INFINITY;

    const rotAfterKeep = contextRotRetention(
      s.context_tokens + Math.floor(0.5 * r * avgNew),
      s.stale_turn_ratio,
      s.tool_output_tokens / Math.max(1, s.context_tokens),
    );
    const rotAfterMask = contextRotRetention(Math.max(12_000, s.context_tokens - s.maskable_tool_tokens), s.stale_turn_ratio, 0.15);
    const qCostKeep = Math.max(0, 0.86 - rotAfterKeep) * 1.1;
    const qCostMask = Math.max(0, 0.86 - rotAfterMask) * 1.1 + 0.012;
    const qCostComp = 0.035;

    const scoreKeep = cKeep + qCostKeep - 0.03 * (probs[0] ?? 0);
    const scoreMask = cMask + qCostMask - 0.03 * (probs[1] ?? 0);
    const scoreComp = cComp + qCostComp - 0.03 * (probs[2] ?? 0);

    if (approachingCliff && r >= 3) {
      if (canMask && s.context_tokens - s.maskable_tool_tokens < Math.floor(0.75 * p.c_cliff) && scoreMask <= scoreComp + 0.05) {
        return ["mask_old_tool_outputs", { reason_code: 3.0, savings_est: cKeep - cMask }];
      }
      if (canCompact) {
        return ["compact_summarize", { reason_code: 4.0, savings_est: cKeep - cComp }];
      }
    }

    const best = Math.min(scoreKeep, scoreMask, scoreComp);
    if (best === scoreMask && canMask && scoreMask < scoreKeep - 0.015) {
      return ["mask_old_tool_outputs", { reason_code: 5.0, savings_est: cKeep - cMask }];
    }
    if (best === scoreComp && canCompact && scoreComp < scoreKeep - 0.02) {
      return ["compact_summarize", { reason_code: 6.0, savings_est: cKeep - cComp }];
    }
    return ["keep", { reason_code: 0.0, p_keep: probs[0] ?? 0 }];
  }
}

export function createDefaultContextPolicy(profileName = "frontier_200k_cliff"): OctoHybridContextPolicy {
  const weights = loadClassifierWeights();
  const clf = new FastMultinomialClassifier(weights);
  const profile = PROFILES[profileName] ?? PROFILES.frontier_200k_cliff!;
  return new OctoHybridContextPolicy(clf, profile);
}

export function getDefaultContextPolicy(): OctoHybridContextPolicy {
  if (!defaultPolicy) {
    defaultPolicy = createDefaultContextPolicy();
  }
  return defaultPolicy;
}

export function clearDefaultContextPolicyForTests(): void {
  defaultPolicy = undefined;
}

export function manageContext(
  state: SessionStateInput,
  profileName = "frontier_200k_cliff",
  nextStepTokensIn = 0,
  warmCacheOverride?: boolean,
): ContextManageResult {
  const profile = PROFILES[profileName] ?? PROFILES.frontier_200k_cliff!;
  const policy = getDefaultContextPolicy();
  const [action, meta] = policy.decide(state, profile);
  const features = sessionToFeatures(state, profile);

  let cliffGuard = false;
  let actionFinal = action;
  if (action === "keep" && state.context_tokens + nextStepTokensIn > Math.floor(0.95 * profile.c_cliff)) {
    actionFinal = "compact_summarize";
    cliffGuard = true;
  }

  const cKeep = futureCostKeep(
    state.context_tokens,
    clampRemainingTurns(state.estimated_remaining_turns),
    state.avg_new_tokens_per_turn ?? 4500,
    state.avg_out_tokens_per_turn ?? 900,
    profile,
  );
  let compactionCost = 0;
  let cNew = state.context_tokens;
  if (actionFinal === "compact_summarize") {
    [compactionCost, cNew] = compactionCallCost(state.context_tokens, profile, 0.15, true);
  }
  const cAfter =
    actionFinal === "compact_summarize"
      ? futureCostCompact(
          state.context_tokens,
          clampRemainingTurns(state.estimated_remaining_turns),
          state.avg_new_tokens_per_turn ?? 4500,
          state.avg_out_tokens_per_turn ?? 900,
          profile,
          true,
        )
      : cKeep;
  const kvDelta = cAfter - cKeep;

  const plan: Record<string, unknown> = {
    action: actionFinal,
    profile: profileName,
    context_before: state.context_tokens,
    context_after_estimate:
      actionFinal === "mask_old_tool_outputs"
        ? Math.max(8000, state.context_tokens - state.maskable_tool_tokens)
        : actionFinal === "compact_summarize"
          ? cNew
          : actionFinal === "drop_stale_reset"
            ? 2500
            : actionFinal === "branch_fresh_subagent"
              ? state.context_tokens
              : state.context_tokens,
  };

  const turnIndex = state.turn_index ?? 1;
  const prefix = shortSessionPromptPrefixTokens(state.context_tokens, nextStepTokensIn);
  const warmCache = warmCacheOverride ?? state.cache_hit_streak > 0;
  const short = evaluateOctoShortSessionRuleV1(
    turnIndex,
    prefix,
    warmCache,
    shortSessionInputsFromPartial({
      cache_ttl: state.cache_ttl,
      min_cache_prefix_tokens: state.min_cache_prefix_tokens,
      declared_short_task: state.declared_short_task,
      expected_turns_hint: state.expected_turns_hint,
    }),
  );

  return {
    action: actionFinal,
    meta,
    features,
    profile: profileName,
    context_tokens_estimate: state.context_tokens,
    cliff_guard_triggered: cliffGuard,
    compaction_cost_usd: compactionCost,
    kv_cache_cost_delta_usd: kvDelta,
    plan,
    cache_write_enabled: short.cache_write_enabled,
    cache_ttl: short.cache_ttl,
    min_cache_prefix_tokens: short.min_cache_prefix_tokens,
    cache_write_multiplier: short.cache_write_multiplier,
    n_star_cache: short.n_star_cache,
    short_session_rule: short.rule_version,
    short_1h: short.short_1h,
  };
}

export function estimateContextTokensFromMessages(messages?: Record<string, unknown>[], prompt?: string): number {
  let chars = (prompt ?? "").length;
  if (messages) {
    for (const m of messages) {
      chars += JSON.stringify(m).length;
    }
  }
  return Math.max(3500, Math.floor(chars / 3.5));
}

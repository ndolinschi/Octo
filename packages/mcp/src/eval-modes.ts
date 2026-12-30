import type { Layer1RouteResult, MLRouterSignal } from "./engine/types.js";
import { EFFORTS, EXEC_MODES, TIERS } from "./engine/types.js";

export const EVAL_MODES_ENV = "OCTO_MCP_EVAL_MODES";

export type L2Mode = "ladder" | "passthrough" | "ladder_no_model";
export type CacheSwitchPolicy = "lose_on_switch" | "keep_previous_within_ttl";

export interface L1OverrideInput {
  tier: number;
  effort?: number;
  exec_mode?: number;
  p_low?: number;
  p_mid?: number;
  p_high?: number;
}

export interface EvalComposeFields {
  l1_override?: L1OverrideInput;
  l2_mode?: L2Mode;
  cache_switch_policy?: CacheSwitchPolicy;
  /** Steps between uses of the same main tier while cache stays valid (simulation only). */
  cache_ttl_steps?: number;
}

export function evalModesEnabled(): boolean {
  const v = process.env[EVAL_MODES_ENV]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function usesEvalComposeFields(fields: EvalComposeFields): boolean {
  if (fields.l1_override !== undefined) {
    return true;
  }
  if (fields.l2_mode !== undefined && fields.l2_mode !== "ladder") {
    return true;
  }
  if (fields.cache_switch_policy !== undefined && fields.cache_switch_policy !== "lose_on_switch") {
    return true;
  }
  if (fields.cache_ttl_steps !== undefined) {
    return true;
  }
  return false;
}

export class EvalModesRejectedError extends Error {
  readonly code = "eval_modes_rejected";

  constructor(message: string) {
    super(message);
    this.name = "EvalModesRejectedError";
  }
}

export function assertEvalComposeAllowed(fields: EvalComposeFields, backendKind: "standalone" | "router"): void {
  if (!usesEvalComposeFields(fields)) {
    return;
  }
  if (backendKind === "router") {
    throw new EvalModesRejectedError(
      "octo_compose_step eval options (l1_override, l2_mode, cache_switch_policy, cache_ttl_steps) are not supported when OCTO_ROUTER_URL proxies to an external router",
    );
  }
  if (!evalModesEnabled()) {
    throw new EvalModesRejectedError(`octo_compose_step eval options require ${EVAL_MODES_ENV}=1`);
  }
}

type L1OverrideParsed = {
  tier: number;
  effort?: number | undefined;
  exec_mode?: number | undefined;
  p_low?: number | undefined;
  p_mid?: number | undefined;
  p_high?: number | undefined;
};

export function compactL1Override(override: L1OverrideParsed): L1OverrideInput {
  const out: L1OverrideInput = { tier: override.tier };
  if (override.effort !== undefined) {
    out.effort = override.effort;
  }
  if (override.exec_mode !== undefined) {
    out.exec_mode = override.exec_mode;
  }
  if (override.p_low !== undefined) {
    out.p_low = override.p_low;
  }
  if (override.p_mid !== undefined) {
    out.p_mid = override.p_mid;
  }
  if (override.p_high !== undefined) {
    out.p_high = override.p_high;
  }
  return out;
}

export function layer1FromOverride(override: L1OverrideInput): Layer1RouteResult {
  const tier = Math.min(2, Math.max(0, Math.trunc(override.tier)));
  const effort = Math.min(2, Math.max(0, Math.trunc(override.effort ?? 0)));
  const exec_mode = Math.min(2, Math.max(0, Math.trunc(override.exec_mode ?? 0)));
  const p_low = override.p_low ?? (tier === 0 ? 0.9 : 0.1);
  const p_mid = override.p_mid ?? (tier === 1 ? 0.9 : 0.5);
  const p_high = override.p_high ?? (tier === 2 ? 0.9 : 0.1);
  const signal: MLRouterSignal = { tier, effort, exec_mode, p_low, p_mid, p_high };
  return {
    tier: TIERS[tier]!,
    reasoning_effort: EFFORTS[effort]!,
    execution_mode: EXEC_MODES[exec_mode]!,
    probabilities: { low: p_low, mid: p_mid, high: p_high },
    confidence: Math.max(p_low, p_mid, p_high),
    language: { non_english: false, hint: "en" },
    model_version: "eval_override",
    preset: "eval",
    recommended_provider_strategy: {
      mode: "eval_override",
      kv_cache_policy: "default",
      dispatch: "direct",
      note: "l1_override",
    },
    signal,
    model_used: "override",
    l1_ms: 0,
  };
}

/** Default step-count TTL when cache_switch_policy keeps cache across tier switches. */
export const DEFAULT_CACHE_TTL_STEPS = 50;

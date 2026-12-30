import { randomUUID } from "node:crypto";

import {
  assertComposeEvalConsistency,
  assertEvalComposeAllowed,
  EvalModesRejectedError,
  type EvalComposeFields,
} from "./eval-modes.js";
import { BoundedMap } from "./bounded-map.js";
import { exportPresetResource } from "./engine/config.js";
import { EscalationLadderStateMachine, RUNG_SPEC } from "./engine/layer2.js";
import { estimateContextTokensFromMessages, manageContext } from "./engine/layer3.js";
import { evaluateOctoShortSessionRuleV1, type ShortSessionInputs } from "./engine/shortSession.js";
import { OctoCompositionEngine, type UnifiedOctoSession } from "./engine/session.js";
import type { CascadeMode, StepTelemetry } from "./engine/types.js";
import { EFFORTS, Rung, TIERS } from "./engine/types.js";
import { isRouterFallbackError, RouterClient, RouterHttpError, validateRouterBaseUrl } from "./router-client.js";

const MAX_LADDERS = 256;

export interface OctoBackend {
  routeRequest(args: RouteRequestArgs): Promise<Record<string, unknown>>;
  escalateStep(args: EscalateArgs): Promise<Record<string, unknown>>;
  manageContext(args: ManageContextArgs): Promise<Record<string, unknown>>;
  composeStep(args: ComposeStepArgs): Promise<Record<string, unknown>>;
  sessionTelemetry(sessionId: string): Record<string, unknown> | null;
  presetsResource(): Record<string, unknown>;
  sessionResource(sessionId: string): Record<string, unknown> | null;
}

export interface RouteRequestArgs {
  prompt: string;
  messages?: Record<string, unknown>[];
  tools?: Record<string, unknown>[];
  preset?: string;
  model_version?: string;
  cascade_mode?: CascadeMode;
}

export interface EscalateArgs extends ShortSessionInputs {
  session_id: string;
  telemetry: StepTelemetry;
  ml_signal?: {
    tier: number;
    effort: number;
    exec_mode: number;
    p_low: number;
    p_mid: number;
    p_high: number;
  };
  turn_index?: number;
  warm_cache?: boolean;
}

export interface ManageContextArgs {
  session_id?: string;
  state: {
    context_tokens: number;
    tool_output_tokens: number;
    maskable_tool_tokens: number;
    stale_turn_ratio: number;
    topic_similarity_drop: number;
    estimated_remaining_turns: number;
    cache_hit_streak: number;
    upcoming_tool_tokens: number;
    avg_new_tokens_per_turn?: number;
    avg_out_tokens_per_turn?: number;
    turns_since_last_action?: number;
    cache_ttl?: "5m" | "1h";
    min_cache_prefix_tokens?: number;
    declared_short_task?: boolean;
    expected_turns_hint?: number;
    turn_index?: number;
  };
  pricing_profile?: string;
  next_step_tokens_in?: number;
  cache_ttl?: "5m" | "1h";
  min_cache_prefix_tokens?: number;
  declared_short_task?: boolean;
  expected_turns_hint?: number;
  turn_index?: number;
  warm_cache?: boolean;
}

export interface ComposeStepArgs extends ShortSessionInputs, EvalComposeFields {
  session_id?: string;
  prompt: string;
  telemetry: StepTelemetry;
  remaining_turns_est?: number;
  stale_turn_ratio?: number;
  topic_similarity_drop?: number;
  upcoming_tool_tokens?: number;
  enable_layer2?: boolean;
  enable_layer3?: boolean;
}

function evalFieldsFromCompose(args: ComposeStepArgs): EvalComposeFields {
  return {
    ...(args.l1_override !== undefined ? { l1_override: args.l1_override } : {}),
    ...(args.l2_mode !== undefined ? { l2_mode: args.l2_mode } : {}),
    ...(args.cache_switch_policy !== undefined ? { cache_switch_policy: args.cache_switch_policy } : {}),
    ...(args.cache_ttl_steps !== undefined ? { cache_ttl_steps: args.cache_ttl_steps } : {}),
    ...(args.ladder_no_model_keep_l1_exec_mode !== undefined
      ? { ladder_no_model_keep_l1_exec_mode: args.ladder_no_model_keep_l1_exec_mode }
      : {}),
  };
}

export class StandaloneBackend implements OctoBackend {
  readonly engine = new OctoCompositionEngine();
  readonly ladders = new BoundedMap<string, EscalationLadderStateMachine>(MAX_LADDERS);

  async routeRequest(args: RouteRequestArgs): Promise<Record<string, unknown>> {
    await this.engine.layer1.ready();
    const r = await this.engine.layer1.routeAsync(args.prompt, {
      ...(args.messages !== undefined ? { messages: args.messages } : {}),
      ...(args.tools !== undefined ? { tools: args.tools } : {}),
      ...(args.preset !== undefined ? { preset: args.preset } : {}),
      ...(args.model_version !== undefined ? { model_version: args.model_version } : {}),
      ...(args.cascade_mode !== undefined ? { cascade_mode: args.cascade_mode } : {}),
    });
    return {
      tier: r.tier,
      reasoning_effort: r.reasoning_effort,
      execution_mode: r.execution_mode,
      probabilities: r.probabilities,
      confidence: r.confidence,
      language: r.language,
      model_version: r.model_version,
      preset: r.preset,
      recommended_provider_strategy: r.recommended_provider_strategy,
      model_used: r.model_used,
      ...(r.fallback_reason !== undefined ? { fallback_reason: r.fallback_reason } : {}),
      backend: "standalone",
    };
  }

  async escalateStep(args: EscalateArgs): Promise<Record<string, unknown>> {
    let sm = this.ladders.get(args.session_id);
    if (!sm) {
      sm = new EscalationLadderStateMachine();
      this.ladders.set(args.session_id, sm);
    }
    const ml = args.ml_signal ?? {
      tier: 0,
      effort: 0,
      exec_mode: 0,
      p_low: 0.8,
      p_mid: 0.5,
      p_high: 0.2,
    };
    const ctxBefore = sm.liveContextTokens;
    const prefix = ctxBefore + args.telemetry.tokens_in;
    const turnIndex = args.turn_index ?? args.telemetry.step_idx + 1;
    const warmCache = args.warm_cache ?? (ctxBefore > 0 && sm.activeMainTier !== null);
    const short = evaluateOctoShortSessionRuleV1(turnIndex, prefix, warmCache, args);
    const dec = sm.step(args.telemetry, ml, short);
    return { ...formatEscalation(dec), ...formatShortSession(short) };
  }

  async manageContext(args: ManageContextArgs): Promise<Record<string, unknown>> {
    const state = {
      ...args.state,
      ...(args.cache_ttl !== undefined ? { cache_ttl: args.cache_ttl } : {}),
      ...(args.min_cache_prefix_tokens !== undefined ? { min_cache_prefix_tokens: args.min_cache_prefix_tokens } : {}),
      ...(args.declared_short_task !== undefined ? { declared_short_task: args.declared_short_task } : {}),
      ...(args.expected_turns_hint !== undefined ? { expected_turns_hint: args.expected_turns_hint } : {}),
      ...(args.turn_index !== undefined ? { turn_index: args.turn_index } : {}),
    };
    const result = manageContext(state, args.pricing_profile ?? "frontier_200k_cliff", args.next_step_tokens_in ?? 0, args.warm_cache);
    return { ...result, backend: "standalone" };
  }

  async composeStep(args: ComposeStepArgs): Promise<Record<string, unknown>> {
    assertEvalComposeAllowed(evalFieldsFromCompose(args), "standalone");
    const sessionId = args.session_id ?? randomUUID();
    let session = this.engine.getSession(sessionId);
    assertComposeEvalConsistency(args, session);
    if (!session) {
      session = this.engine.newSession(
        sessionId,
        estimateContextTokensFromMessages(undefined, args.prompt),
        args.enable_layer2 ?? true,
        args.enable_layer3 ?? true,
        {
          ...(args.l2_mode !== undefined ? { l2_mode: args.l2_mode } : {}),
          ...(args.cache_switch_policy !== undefined ? { cache_switch_policy: args.cache_switch_policy } : {}),
          ...(args.cache_ttl_steps !== undefined ? { cache_ttl_steps: args.cache_ttl_steps } : {}),
          ...(args.ladder_no_model_keep_l1_exec_mode !== undefined
            ? { ladder_no_model_keep_l1_exec_mode: args.ladder_no_model_keep_l1_exec_mode }
            : {}),
        },
      );
    }
    const stepOpts: Parameters<UnifiedOctoSession["step"]>[2] = {};
    if (args.remaining_turns_est !== undefined) {
      stepOpts.remaining_turns_est = args.remaining_turns_est;
    }
    if (args.stale_turn_ratio !== undefined) {
      stepOpts.stale_turn_ratio = args.stale_turn_ratio;
    }
    if (args.topic_similarity_drop !== undefined) {
      stepOpts.topic_similarity_drop = args.topic_similarity_drop;
    }
    if (args.upcoming_tool_tokens !== undefined) {
      stepOpts.upcoming_tool_tokens = args.upcoming_tool_tokens;
    }
    if (args.cache_ttl !== undefined) {
      stepOpts.cache_ttl = args.cache_ttl;
    }
    if (args.min_cache_prefix_tokens !== undefined) {
      stepOpts.min_cache_prefix_tokens = args.min_cache_prefix_tokens;
    }
    if (args.declared_short_task !== undefined) {
      stepOpts.declared_short_task = args.declared_short_task;
    }
    if (args.expected_turns_hint !== undefined) {
      stepOpts.expected_turns_hint = args.expected_turns_hint;
    }
    if (args.l1_override !== undefined) {
      stepOpts.l1_override = args.l1_override;
    }
    await this.engine.layer1.ready();
    const decision = await session.step(args.prompt, args.telemetry, stepOpts);
    return {
      session_id: sessionId,
      decision,
      telemetry: session.telemetry(),
      backend: "standalone",
    };
  }

  sessionTelemetry(sessionId: string): Record<string, unknown> | null {
    try {
      const t = this.engine.sessionTelemetry(sessionId);
      return t ? { ...t, backend: "standalone" } : null;
    } catch (e) {
      process.stderr.write(`sessionTelemetry error: ${e instanceof Error ? e.message : String(e)}\n`);
      return null;
    }
  }

  presetsResource(): Record<string, unknown> {
    return exportPresetResource();
  }

  sessionResource(sessionId: string): Record<string, unknown> | null {
    return this.sessionTelemetry(sessionId);
  }
}

export class RouterBackedBackend implements OctoBackend {
  readonly fallback = new StandaloneBackend();
  readonly client: RouterClient;

  constructor(routerUrl: string) {
    this.client = new RouterClient(validateRouterBaseUrl(routerUrl));
  }

  async routeRequest(args: RouteRequestArgs): Promise<Record<string, unknown>> {
    try {
      const res = await this.client.postJson<Record<string, unknown>>("/autoroute/v1/route", {
        task: args.prompt,
        messages: args.messages,
        tools: args.tools,
        preset: args.preset,
        model_version: args.model_version,
        cascade_mode: args.cascade_mode,
      });
      return { ...res, backend: "router" };
    } catch (e) {
      if (isRouterFallbackError(e)) {
        const fb = await this.fallback.routeRequest(args);
        const errMsg = e instanceof RouterHttpError ? e.sanitized : e instanceof Error ? e.message : "router error";
        return { ...fb, router_fallback: true, router_error: errMsg };
      }
      if (e instanceof RouterHttpError) {
        throw new Error(e.sanitized);
      }
      throw e;
    }
  }

  async escalateStep(args: EscalateArgs): Promise<Record<string, unknown>> {
    try {
      return {
        ...(await this.client.postJson("/autoroute/v1/compose/step", {
          mode: "escalate",
          ...args,
        })),
        backend: "router",
      };
    } catch (e) {
      if (isRouterFallbackError(e)) {
        return this.fallback.escalateStep(args);
      }
      if (e instanceof RouterHttpError) {
        throw new Error(e.sanitized);
      }
      throw e;
    }
  }

  async manageContext(args: ManageContextArgs): Promise<Record<string, unknown>> {
    try {
      return {
        ...(await this.client.postJson("/autoroute/v1/compose/context", args)),
        backend: "router",
      };
    } catch (e) {
      if (isRouterFallbackError(e)) {
        return this.fallback.manageContext(args);
      }
      if (e instanceof RouterHttpError) {
        throw new Error(e.sanitized);
      }
      throw e;
    }
  }

  async composeStep(args: ComposeStepArgs): Promise<Record<string, unknown>> {
    const evalFields = evalFieldsFromCompose(args);
    assertEvalComposeAllowed(evalFields, "router");
    const sessionId = args.session_id ?? randomUUID();
    assertComposeEvalConsistency(args, this.fallback.engine.getSession(sessionId));
    try {
      return {
        ...(await this.client.postJson("/autoroute/v1/compose/step", {
          session_id: sessionId,
          ...args,
        })),
        backend: "router",
      };
    } catch (e) {
      if (e instanceof EvalModesRejectedError) {
        throw e;
      }
      if (isRouterFallbackError(e)) {
        return this.fallback.composeStep({ ...args, session_id: sessionId });
      }
      if (e instanceof RouterHttpError) {
        throw new Error(e.sanitized);
      }
      throw e;
    }
  }

  sessionTelemetry(sessionId: string): Record<string, unknown> | null {
    try {
      return this.fallback.sessionTelemetry(sessionId);
    } catch {
      return null;
    }
  }

  presetsResource(): Record<string, unknown> {
    return this.fallback.presetsResource();
  }

  sessionResource(sessionId: string): Record<string, unknown> | null {
    return this.sessionTelemetry(sessionId);
  }
}

function formatShortSession(short: ReturnType<typeof evaluateOctoShortSessionRuleV1>): Record<string, unknown> {
  return {
    cache_write_enabled: short.cache_write_enabled,
    cache_ttl: short.cache_ttl,
    min_cache_prefix_tokens: short.min_cache_prefix_tokens,
    cache_write_multiplier: short.cache_write_multiplier,
    n_star_cache: short.n_star_cache,
    short_session_rule: short.rule_version,
    declared_short: short.declared_short,
    short_1h: short.short_1h,
  };
}

function formatEscalation(dec: {
  step_idx: number;
  rung: Rung;
  tier: number;
  effort: number;
  use_subagent: boolean;
  recommend_swarm: boolean;
  escalated_from: Rung | null;
  escalation_reasons: string[];
  is_weak_to_strong_jump: boolean;
  compaction_triggered: boolean;
  compacted_from_tokens: number;
  compacted_to_tokens: number;
  cache_miss: boolean;
  live_context_before: number;
  live_context_after: number;
}): Record<string, unknown> {
  const [, , label] = RUNG_SPEC[dec.rung];
  return {
    rung: dec.rung,
    rung_label: label,
    tier: TIERS[dec.tier],
    reasoning_effort: EFFORTS[dec.effort],
    use_subagent: dec.use_subagent,
    recommend_swarm: dec.recommend_swarm,
    escalated_from: dec.escalated_from === null ? null : Rung[dec.escalated_from],
    escalation_reasons: dec.escalation_reasons,
    is_weak_to_strong_jump: dec.is_weak_to_strong_jump,
    compaction_triggered: dec.compaction_triggered,
    compacted_from_tokens: dec.compacted_from_tokens,
    compacted_to_tokens: dec.compacted_to_tokens,
    cache_miss: dec.cache_miss,
    live_context_before: dec.live_context_before,
    live_context_after: dec.live_context_after,
    backend: "standalone",
  };
}

export function createBackend(routerUrl?: string): OctoBackend {
  const url = routerUrl ?? process.env.OCTO_ROUTER_URL;
  if (url) {
    return new RouterBackedBackend(url);
  }
  return new StandaloneBackend();
}

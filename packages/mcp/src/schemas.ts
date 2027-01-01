import * as z from "zod/v4";

export const stepTelemetrySchema = z.object({
  step_idx: z.number().int().nonnegative(),
  tokens_in: z.number().int().nonnegative(),
  tokens_out: z.number().int().nonnegative(),
  files_touched_count: z.number().int().nonnegative().default(0),
  services_touched_count: z.number().int().nonnegative().default(0),
  consecutive_test_failures: z.number().int().nonnegative().default(0),
  tool_calls_without_progress: z.number().int().nonnegative().default(0),
  reasoning_tokens_by_rung: z
    .record(
      z.string(),
      z.number().refine((n) => Number.isFinite(n) && Number.isInteger(n) && n >= 0, "reasoning_tokens_by_rung values must be non-negative integers"),
    )
    .default({}),
});

export const cacheTtlSchema = z.enum(["5m", "1h"]);

export const shortSessionFieldsSchema = {
  cache_ttl: cacheTtlSchema.optional(),
  min_cache_prefix_tokens: z.number().int().nonnegative().optional(),
  declared_short_task: z.boolean().optional(),
  expected_turns_hint: z.number().int().positive().optional(),
};

export const sessionStateSchema = z.object({
  context_tokens: z.number().int().nonnegative(),
  tool_output_tokens: z.number().int().nonnegative(),
  maskable_tool_tokens: z.number().int().nonnegative(),
  stale_turn_ratio: z.number().min(0).max(1),
  topic_similarity_drop: z.number().min(0).max(1),
  estimated_remaining_turns: z.number().int().positive().max(1000),
  cache_hit_streak: z.number().int().nonnegative(),
  upcoming_tool_tokens: z.number().int().nonnegative(),
  avg_new_tokens_per_turn: z.number().int().positive().optional(),
  avg_out_tokens_per_turn: z.number().int().positive().optional(),
  turns_since_last_action: z.number().int().nonnegative().optional(),
  ...shortSessionFieldsSchema,
  turn_index: z.number().int().positive().optional(),
});

export const mlSignalSchema = z.object({
  tier: z.number().int().min(0).max(2),
  effort: z.number().int().min(0).max(2),
  exec_mode: z.number().int().min(0).max(2),
  p_low: z.number().min(0).max(1),
  p_mid: z.number().min(0).max(1),
  p_high: z.number().min(0).max(1),
});

export const cascadeModeSchema = z.enum(["unified_strict", "eval_lift"]);

/** Steps left in the session; 0 means the current step is the last. */
export const remainingTurnsEstSchema = z.number().int().nonnegative().max(1000);

export const l1OverrideSchema = z.object({
  tier: z.number().int().min(0).max(2),
  effort: z.number().int().min(0).max(2).optional(),
  exec_mode: z.number().int().min(0).max(2).optional(),
  p_low: z.number().min(0).max(1).optional(),
  p_mid: z.number().min(0).max(1).optional(),
  p_high: z.number().min(0).max(1).optional(),
});

export const l2ModeSchema = z.enum(["ladder", "passthrough", "passthrough_pure", "ladder_no_model"]);

export const cacheSwitchPolicySchema = z.enum(["lose_on_switch", "keep_previous_within_ttl"]);

/** Gated by `OCTO_MCP_EVAL_MODES=1`; see packages/mcp/README.md */
export const evalComposeFieldsSchema = {
  l1_override: l1OverrideSchema.optional(),
  l2_mode: l2ModeSchema.optional(),
  cache_switch_policy: cacheSwitchPolicySchema.optional(),
  cache_ttl_steps: z.number().int().positive().max(10_000).optional(),
  ladder_no_model_keep_l1_exec_mode: z.boolean().optional(),
};

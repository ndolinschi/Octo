export const TIERS = ["low", "mid", "high"] as const;
export type TierName = (typeof TIERS)[number];

export const EFFORTS = ["low", "medium", "high"] as const;
export type EffortName = (typeof EFFORTS)[number];

export const EXEC_MODES = ["direct", "subagent", "swarm"] as const;
export type ExecModeName = (typeof EXEC_MODES)[number];

export const CONTEXT_ACTIONS = ["keep", "mask_old_tool_outputs", "compact_summarize", "branch_fresh_subagent", "drop_stale_reset"] as const;
export type ContextAction = (typeof CONTEXT_ACTIONS)[number];

export type CascadeMode = "unified_strict" | "eval_lift";

export type Layer1FallbackReason =
  "non_english_no_v8" | "tokenizer_missing" | "sha_mismatch" | "model_missing" | "onnx_load_failed" | "no_models_dir" | "heuristic_default";

export interface Layer1RouteResult {
  tier: TierName;
  reasoning_effort: EffortName;
  execution_mode: ExecModeName;
  probabilities: RouteProbabilities;
  confidence: number;
  language: { non_english: boolean; hint: string };
  model_version: string;
  preset: string;
  recommended_provider_strategy: ProviderStrategy;
  signal: MLRouterSignal;
  model_used: string;
  /** Present when `model_used` is `fallback`. */
  fallback_reason?: Layer1FallbackReason;
  l1_ms: number;
}

export interface MLRouterSignal {
  tier: number;
  effort: number;
  exec_mode: number;
  p_low: number;
  p_mid: number;
  p_high: number;
}

export interface RouteProbabilities {
  low: number;
  mid: number;
  high: number;
}

export interface ProviderStrategy {
  mode: string;
  kv_cache_policy: string;
  dispatch: string;
  note: string;
  [key: string]: unknown;
}

export enum Rung {
  LOW_LOW = 0,
  LOW_MED = 1,
  LOW_HIGH = 2,
  STRONG_MED = 3,
  FRONTIER_HIGH = 4,
}

export interface StepTelemetry {
  step_idx: number;
  tokens_in: number;
  tokens_out: number;
  files_touched_count: number;
  services_touched_count: number;
  consecutive_test_failures: number;
  tool_calls_without_progress: number;
  reasoning_tokens_by_rung: Record<number, number>;
}

export interface StepDecision {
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
  cached_prefix_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  compaction_cost_tokens_cached: number;
  compaction_cost_tokens_uncached: number;
  compaction_cost_tokens_out: number;
  compaction_summarizer_tier: number;
}

export interface SessionStateInput {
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
}

export interface ContextManageResult {
  action: ContextAction;
  meta: Record<string, number>;
  features: number[];
  profile: string;
  context_tokens_estimate: number;
  cliff_guard_triggered: boolean;
  compaction_cost_usd: number;
  kv_cache_cost_delta_usd: number;
  plan: Record<string, unknown>;
  cache_write_enabled?: boolean;
  cache_ttl?: "5m" | "1h";
  min_cache_prefix_tokens?: number;
  cache_write_multiplier?: number;
  n_star_cache?: number;
  short_session_rule?: string;
  short_1h?: boolean;
}

export interface L1Probabilities {
  low: number;
  mid: number;
  high: number;
}

export interface UnifiedStepDecision {
  step_idx: number;
  l1_model_used: string;
  l1_lang_hint: string;
  l1_tier: TierName;
  l1_effort: EffortName;
  l1_exec_mode: ExecModeName;
  l1_probabilities: L1Probabilities;
  context_action: ContextAction;
  context_tokens_before_l3: number;
  context_tokens_after_l3: number;
  l3_compaction_cost_usd: number;
  main_step_cost_usd: number;
  l2_compaction_cost_usd: number;
  subagent_step_cost_usd: number;
  l3_cache_invalidated: boolean;
  /** Main-tier index whose KV prefix was billed when keep_previous_within_ttl applies; null when fresh. */
  cache_source_tier: number | null;
  rung: Rung;
  tier: number;
  tier_name: TierName;
  effort: EffortName;
  use_subagent: boolean;
  recommend_swarm: boolean;
  escalated_from: Rung | null;
  escalation_reasons: string[];
  l2_compaction_handoff: boolean;
  cache_miss: boolean;
  cached_prefix_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_input_tokens: number;
  crossed_200k_cliff: boolean;
  step_cost_usd: number;
  live_context_after: number;
  l1_ms: number;
  l2_ms: number;
  l3_ms: number;
  total_decision_ms: number;
  cache_write_enabled: boolean;
  cache_ttl: "5m" | "1h";
  min_cache_prefix_tokens: number;
  cache_write_multiplier: number;
  n_star_cache: number;
  short_session_rule: string;
  declared_short: boolean;
  short_1h: boolean;
}

export interface SessionTelemetrySummary {
  session_id: string;
  step_count: number;
  total_cost_usd: number;
  baseline_cost_usd: number;
  net_savings_pct: number;
  cache_hits: number;
  cache_misses: number;
  cache_hit_rate: number;
  cliff_crossings: number;
  rung_distribution: Record<string, number>;
  steps: UnifiedStepDecision[];
  live_context_tokens: number;
  enable_layer2: boolean;
  enable_layer3: boolean;
  cache_write_enabled?: boolean;
  cache_ttl?: "5m" | "1h";
  min_cache_prefix_tokens?: number;
  cache_write_multiplier?: number;
  n_star_cache?: number;
  short_session_rule?: string;
}

export const STANDARD_3TIER_RATES: Record<number, readonly [number, number]> = {
  0: [0.8, 4.0],
  1: [3.0, 15.0],
  2: [15.0, 75.0],
};

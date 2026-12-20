import type { EffortName, ExecModeName, ProviderStrategy, TierName } from "./types.js";

const PROVIDER_POOLS: Record<TierName, string[]> = {
  low: [
    "google/gemini-2.5-flash",
    "anthropic/claude-haiku-4.5",
    "openai/gpt-4.1-mini",
    "deepseek/deepseek-v3",
  ],
  mid: ["anthropic/claude-sonnet-4.5", "openai/gpt-4.1", "google/gemini-2.5-pro"],
  high: ["anthropic/claude-opus-4.5", "openai/o3", "google/gemini-2.5-pro"],
};

export function buildProviderStrategy(
  tier: TierName,
  effort: EffortName,
  execMode: ExecModeName,
): ProviderStrategy {
  if (execMode === "subagent") {
    const subTier: TierName = tier !== "high" ? "low" : "mid";
    return {
      mode: "subagent",
      kv_cache_policy: "preserve_main_thread_kv_cache",
      dispatch: "isolated_fresh_context_subagent",
      subagent_tier: subTier,
      fresh_context_budget_tokens: 2500,
      return_summary_max_tokens: 200,
      reasoning_effort: subTier === "low" ? "low" : effort,
      provider_pool: PROVIDER_POOLS[subTier],
      note: "Offload isolated read/grep/lint/check step to cheap fresh-context subagent without busting main-thread KV cache.",
    };
  }
  if (execMode === "swarm") {
    return {
      mode: "swarm",
      kv_cache_policy: "isolated_parallel_workers",
      dispatch: "frontier_planner_plus_parallel_cheap_workers",
      planner_tier: "high",
      worker_tier: "low",
      synthesizer_tier: "high",
      reasoning_effort: effort,
      planner_pool: PROVIDER_POOLS.high,
      worker_pool: PROVIDER_POOLS.low,
      note: "Decompose parallelizable multi-file task: frontier planner + cheap multi-provider parallel workers + frontier synthesizer.",
    };
  }
  return {
    mode: "direct",
    kv_cache_policy: "sticky_main_thread_highwater",
    dispatch: "single_thread_direct",
    primary_tier: tier,
    reasoning_effort: effort,
    provider_pool: PROVIDER_POOLS[tier],
    note: "Keep main-thread model sticky to preserve KV prompt cache; escalate tier only when step requires higher capability.",
  };
}

export function serializeAgentPayload(
  prompt = "",
  messages?: Record<string, unknown>[],
  tools?: Record<string, unknown>[],
): string {
  if (!messages?.length && !tools?.length) {
    return (prompt ?? "").trim();
  }
  const payload: Record<string, unknown> = {};
  if (tools?.length) {
    payload.tools = tools;
  }
  const msgs: Record<string, unknown>[] = [];
  if (messages) {
    for (const m of messages) {
      if (m && typeof m === "object") {
        msgs.push(m);
      }
    }
  }
  const p = (prompt ?? "").trim();
  if (p) {
    const last = msgs[msgs.length - 1];
    const lastContent =
      typeof last?.content === "string" ? last.content : "";
    if (last?.role !== "user" || lastContent.trim() !== p) {
      msgs.push({ role: "user", content: p });
    }
  }
  if (msgs.length) {
    payload.messages = msgs;
  }
  return JSON.stringify(payload);
}
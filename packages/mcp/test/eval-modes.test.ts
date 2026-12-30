import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { RouterBackedBackend, StandaloneBackend } from "../src/backend.js";
import { EVAL_MODES_ENV } from "../src/eval-modes.js";
import { EscalationLadderStateMachine, rungFromL1Direct } from "../src/engine/layer2.js";
import { OctoCompositionEngine } from "../src/engine/session.js";
import { Rung } from "../src/engine/types.js";

const baseTel = {
  step_idx: 0,
  tokens_in: 2000,
  tokens_out: 400,
  files_touched_count: 0,
  services_touched_count: 0,
  consecutive_test_failures: 0,
  tool_calls_without_progress: 0,
  reasoning_tokens_by_rung: { [Rung.LOW_LOW]: 50, [Rung.FRONTIER_HIGH]: 200 },
};

function withEvalModes<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prev = process.env[EVAL_MODES_ENV];
  process.env[EVAL_MODES_ENV] = "1";
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete process.env[EVAL_MODES_ENV];
    } else {
      process.env[EVAL_MODES_ENV] = prev;
    }
  }
}

afterEach(() => {
  delete process.env[EVAL_MODES_ENV];
});

describe("eval compose modes", () => {
  it("defaults unchanged without eval env or options", async () => {
    const backend = new StandaloneBackend();
    const r = await backend.composeStep({
      session_id: "eval-default",
      prompt: "fix unit test",
      telemetry: { ...baseTel },
    });
    const decision = r.decision as Record<string, unknown>;
    assert.notEqual(decision.l1_model_used, "override");
    assert.ok(decision.l1_probabilities);
    assert.equal(typeof decision.main_step_cost_usd, "number");
    assertCostBreakdown(decision);
  });

  it("rejects eval options when OCTO_MCP_EVAL_MODES is unset", async () => {
    const backend = new StandaloneBackend();
    await assert.rejects(
      () =>
        backend.composeStep({
          session_id: "eval-gate",
          prompt: "x",
          telemetry: { ...baseTel },
          l1_override: { tier: 2 },
        }),
      /OCTO_MCP_EVAL_MODES/,
    );
  });

  it("l1_override fixes high tier and marks override", async () => {
    await withEvalModes(async () => {
      const backend = new StandaloneBackend();
      const r = await backend.composeStep({
        session_id: "eval-always-high",
        prompt: "ignored",
        l1_override: { tier: 2, effort: 2, p_low: 0.05, p_mid: 0.1, p_high: 0.95 },
        telemetry: { ...baseTel },
      });
      const d = r.decision as Record<string, unknown>;
      assert.equal(d.l1_model_used, "override");
      assert.equal(d.l1_tier, "high");
      assert.equal(d.tier, 2);
      assert.deepEqual(d.l1_probabilities, { low: 0.05, mid: 0.1, high: 0.95 });
    });
  });

  it("passthrough keeps rung aligned with L1 without failure escalation", async () => {
    await withEvalModes(async () => {
      const engine = new OctoCompositionEngine();
      const session = engine.newSession("passthrough", 5000, true, false, { l2_mode: "passthrough" });
      const d = await session.step(
        "p",
        {
          ...baseTel,
          consecutive_test_failures: 4,
        },
        { l1_override: { tier: 0, effort: 0, p_mid: 0.99 } },
      );
      assert.equal(d.rung, Rung.LOW_LOW);
      assert.equal(d.tier, 0);
      assert.equal(d.escalation_reasons.length, 0);
    });
  });

  it("ladder_no_model escalates on failures but not on p_mid alone", async () => {
    await withEvalModes(async () => {
      const sm = new EscalationLadderStateMachine();
      const calm = sm.step({ ...baseTel, consecutive_test_failures: 0 }, { tier: 0, effort: 0, exec_mode: 0, p_low: 0.9, p_mid: 1.0, p_high: 0.05 });
      assert.equal(calm.rung, Rung.LOW_LOW);
      const hot = new EscalationLadderStateMachine();
      const bumped = hot.step({ ...baseTel, consecutive_test_failures: 4 }, { tier: 0, effort: 0, exec_mode: 0, p_low: 0.9, p_mid: 0.1, p_high: 0.05 });
      assert.equal(bumped.rung, Rung.FRONTIER_HIGH);
    });

    await withEvalModes(async () => {
      const engine = new OctoCompositionEngine();
      const session = engine.newSession("no-model", 5000, true, false, { l2_mode: "ladder_no_model" });
      const d = await session.step("p", { ...baseTel, consecutive_test_failures: 0 }, { l1_override: { tier: 2, effort: 2, p_mid: 0.1 } });
      assert.equal(d.l1_tier, "high");
      assert.equal(d.rung, Rung.LOW_LOW);
    });
  });

  it("keep_previous_within_ttl restores prefix when returning to a tier in time", () => {
    const sm = new EscalationLadderStateMachine();
    sm.cacheSwitchPolicy = "keep_previous_within_ttl";
    sm.cacheTtlSteps = 10;
    const ml0 = { tier: 0, effort: 0, exec_mode: 0, p_low: 0.9, p_mid: 0.8, p_high: 0.1 };
    const ml2 = { tier: 2, effort: 2, exec_mode: 0, p_low: 0.1, p_mid: 0.2, p_high: 0.9 };
    sm.stepPassthrough({ ...baseTel, step_idx: 0, tokens_in: 1000 }, ml0);
    sm.stepPassthrough({ ...baseTel, step_idx: 1, tokens_in: 1000, tokens_out: 200 }, ml2);
    const back = sm.stepPassthrough({ ...baseTel, step_idx: 3, tokens_in: 1000, tokens_out: 200 }, ml0);
    assert.equal(back.cache_miss, false);
    assert.ok(back.cached_prefix_tokens > 0);
    assert.equal(sm.lastCacheSourceTier(), 0);
  });

  it("step cost breakdown sums to step_cost_usd", async () => {
    const backend = new StandaloneBackend();
    const r = await backend.composeStep({
      session_id: "breakdown",
      prompt: "grep logs",
      telemetry: { ...baseTel, step_idx: 1, consecutive_test_failures: 2 },
    });
    assertCostBreakdown(r.decision as Record<string, unknown>);
  });

  it("rejects eval options when OCTO_ROUTER_URL backend is used", async () => {
    await withEvalModes(async () => {
      const backend = new RouterBackedBackend("http://127.0.0.1:1");
      await assert.rejects(
        () =>
          backend.composeStep({
            prompt: "x",
            telemetry: { ...baseTel },
            l2_mode: "passthrough",
          }),
        /not supported when OCTO_ROUTER_URL/,
      );
    });
  });

  it("rungFromL1Direct maps tier bands", () => {
    assert.equal(rungFromL1Direct({ tier: 0, effort: 0, exec_mode: 0, p_low: 1, p_mid: 0, p_high: 0 }), Rung.LOW_LOW);
    assert.equal(rungFromL1Direct({ tier: 2, effort: 2, exec_mode: 0, p_low: 0, p_mid: 0, p_high: 1 }), Rung.FRONTIER_HIGH);
  });
});

function assertCostBreakdown(d: Record<string, unknown>): void {
  const total = d.step_cost_usd as number;
  const sum =
    (d.main_step_cost_usd as number) + (d.l2_compaction_cost_usd as number) + (d.subagent_step_cost_usd as number) + (d.l3_compaction_cost_usd as number);
  assert.ok(Math.abs(sum - total) < 1e-9, `breakdown ${sum} !== step_cost_usd ${total}`);
}

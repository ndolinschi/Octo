import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadBundledConfig, normalizeRouterConfig } from "../src/engine/config.js";
import { detectNonEnglish } from "../src/engine/language.js";
import { Layer1Router } from "../src/engine/layer1.js";
import { EscalationLadderStateMachine, RUNG_SPEC } from "../src/engine/layer2.js";
import { Rung } from "../src/engine/types.js";
import { manageContext } from "../src/engine/layer3.js";
import { OctoCompositionEngine } from "../src/engine/session.js";
import { PROFILES, turnCost } from "../src/engine/economics.js";
import {
  adjustRungForTier,
  CACHE_READ_MULTIPLIER,
  evaluateOctoShortSessionRuleV1,
  nStarCacheBreakEven,
  rungTierFloor,
  shortSessionPromptPrefixTokens,
} from "../src/engine/shortSession.js";

describe("config normalization", () => {
  it("loads v7/v8/v9a bundled presets", () => {
    const v7 = loadBundledConfig("v7");
    const v8 = loadBundledConfig("v8");
    const v9a = loadBundledConfig("v9a");
    assert.equal(v7.version, "v7");
    assert.equal(v8.version, "v8");
    assert.equal(v9a.version, "v9a");
    assert.ok(v7.presets.quality_q97);
    assert.ok(v8.presets.quality_q97);
    assert.ok(v9a.presets.quality_q97 || v9a.presets.balanced_q95);
  });

  it("bundled v7 production config pins attempt_03 hashes and presets", () => {
    const v7 = loadBundledConfig("v7");
    assert.equal(v7.onnxSha256, "ee1b7cfcb637810a5299998e51c1ed96bced7fae6deffbe525de952878fcd1cf");
    assert.equal(v7.onnxBytes, 34217214);
    assert.deepEqual(v7.temperatures, [2.1421, 1.6508, 1.8079]);
    assert.equal(v7.presets.quality_q97?.tau_low, 0.64);
    assert.equal(v7.presets.quality_q97?.tau_mid, 0.6);
  });

  it("normalizes max_len and head_len aliases", () => {
    const cfg = normalizeRouterConfig({
      version: "v9b",
      max_len: 1024,
      head_len: 256,
      temperatures: [1, 1, 1],
      presets_val_tuned: { quality_q97: { tau_low: 0.6, tau_mid: 0.5 } },
    });
    assert.equal(cfg.maxLen, 1024);
    assert.equal(cfg.headLen, 256);
    assert.equal(cfg.version, "v9b");
  });
});

describe("language detector", () => {
  it("switches on cyrillic and diacritics", () => {
    assert.equal(detectNonEnglish("hello world").nonEnglish, false);
    assert.equal(detectNonEnglish("Привет мир").nonEnglish, true);
    assert.equal(detectNonEnglish("știință").nonEnglish, true);
    const amedee =
      "On what day, month, and year did Amédée Gibaud, a French chess master, die?";
    assert.equal(detectNonEnglish(amedee).nonEnglish, false);
  });
});

describe("layer 1 routing", () => {
  const router = new Layer1Router();
  it("routes English prompts with eval_lift cascade for v7", () => {
    const r = router.route("fix failing unit test in auth module", {
      model_version: "v7",
      preset: "quality_q97",
      cascade_mode: "eval_lift",
    });
    assert.ok(["low", "mid", "high"].includes(r.tier));
    assert.ok(r.recommended_provider_strategy.mode);
    assert.ok(r.confidence > 0);
  });
});

describe("layer 2 escalation", () => {
  it("aligns effort with rung after short-session tier adjust", () => {
    const sm = new EscalationLadderStateMachine();
    const mlHigh = { tier: 2, effort: 2, exec_mode: 0, p_low: 0.1, p_mid: 0.5, p_high: 0.9 };
    const tel = {
      step_idx: 1,
      tokens_in: 800,
      tokens_out: 100,
      files_touched_count: 0,
      services_touched_count: 0,
      consecutive_test_failures: 0,
      tool_calls_without_progress: 0,
      reasoning_tokens_by_rung: { [Rung.LOW_LOW]: 0 },
    };
    sm.step(tel, mlHigh);
    const mlLow = { tier: 0, effort: 0, exec_mode: 0, p_low: 0.95, p_mid: 0.2, p_high: 0.05 };
    const short1h = evaluateOctoShortSessionRuleV1(2, 8000, true, {
      cache_ttl: "1h",
      declared_short_task: true,
      expected_turns_hint: 3,
    });
    const dec = sm.step({ ...tel, step_idx: 2 }, mlLow, short1h);
    assert.equal(dec.tier, 0);
    assert.equal(dec.effort, RUNG_SPEC[dec.rung][1]);
  });
  it("ratchets upward on consecutive test failures", () => {
    const sm = new EscalationLadderStateMachine();
    const ml = { tier: 0, effort: 0, exec_mode: 0, p_low: 0.9, p_mid: 0.8, p_high: 0.1 };
    const tel = {
      step_idx: 0,
      tokens_in: 1200,
      tokens_out: 400,
      files_touched_count: 0,
      services_touched_count: 0,
      consecutive_test_failures: 4,
      tool_calls_without_progress: 0,
      reasoning_tokens_by_rung: { [Rung.LOW_LOW]: 100 },
    };
    const dec = sm.step(tel, ml);
    assert.equal(dec.rung, Rung.FRONTIER_HIGH);
    assert.ok(dec.escalation_reasons.length > 0);
  });

  it("offloads subagent when exec_mode subagent and tier low", () => {
    const sm = new EscalationLadderStateMachine();
    const ml = { tier: 0, effort: 0, exec_mode: 1, p_low: 0.9, p_mid: 0.5, p_high: 0.1 };
    const tel = {
      step_idx: 1,
      tokens_in: 5000,
      tokens_out: 200,
      files_touched_count: 0,
      services_touched_count: 0,
      consecutive_test_failures: 0,
      tool_calls_without_progress: 0,
      reasoning_tokens_by_rung: { [Rung.LOW_LOW]: 0 },
    };
    const dec = sm.step(tel, ml);
    assert.equal(dec.use_subagent, true);
    assert.ok(dec.uncached_input_tokens <= 2500);
  });
});

describe("layer 3 context policy", () => {
  it("forces compact near 200K cliff guard", () => {
    const result = manageContext(
      {
        context_tokens: 192_000,
        tool_output_tokens: 80_000,
        maskable_tool_tokens: 40_000,
        stale_turn_ratio: 0.1,
        topic_similarity_drop: 0.1,
        estimated_remaining_turns: 10,
        cache_hit_streak: 5,
        upcoming_tool_tokens: 0,
      },
      "frontier_200k_cliff",
      12_000,
    );
    assert.equal(result.action, "compact_summarize");
    assert.ok(result.cliff_guard_triggered || result.compaction_cost_usd > 0, "expected cliff guard or compaction economics");
  });

  it("computes KV-cache aware turn costs", () => {
    const p = PROFILES.frontier_200k_cliff!;
    const cheap = turnCost(10_000, 500, 200, p);
    const cliff = turnCost(210_000, 500, 200, p);
    assert.ok(cliff > cheap);
  });
});

describe("short session rule v1", () => {
  it("matches Rust rung tier floor and bounded adjust", () => {
    assert.equal(rungTierFloor(4 as Rung), 2);
    assert.equal(rungTierFloor(5 as Rung), 2);
    assert.equal(rungTierFloor(Rung.STRONG_MED), 1);
    const rung = adjustRungForTier(3, Rung.FRONTIER_HIGH);
    assert.ok(rungTierFloor(rung) <= 2);
  });

  it("NaN n_star for non-finite inputs", () => {
    assert.ok(Number.isNaN(nStarCacheBreakEven(Number.NaN, 2.0)));
    assert.ok(Number.isNaN(nStarCacheBreakEven(CACHE_READ_MULTIPLIER, Number.NaN)));
  });

  it("uses unified prefix token formula", () => {
    assert.equal(shortSessionPromptPrefixTokens(9000, 500), 9500);
  });

  it("forwards short-session state through manageContext", () => {
    const result = manageContext(
      {
        context_tokens: 8000,
        tool_output_tokens: 2000,
        maskable_tool_tokens: 500,
        stale_turn_ratio: 0.05,
        topic_similarity_drop: 0.05,
        estimated_remaining_turns: 4,
        cache_hit_streak: 2,
        upcoming_tool_tokens: 0,
        cache_ttl: "1h",
        declared_short_task: true,
        expected_turns_hint: 3,
        turn_index: 2,
      },
      "frontier_200k_cliff",
      600,
      true,
    );
    assert.equal(result.short_1h, true);
    assert.equal(result.cache_ttl, "1h");
    assert.equal(result.cache_write_enabled, false);
  });

  it("applies Velessus TTL multipliers and min prefix", () => {
    assert.equal(nStarCacheBreakEven(CACHE_READ_MULTIPLIER, 1.25) < nStarCacheBreakEven(CACHE_READ_MULTIPLIER, 2.0), true);
    const below = evaluateOctoShortSessionRuleV1(1, 500, false, { min_cache_prefix_tokens: 1024 });
    assert.equal(below.cache_write_enabled, false);
    const short1h = evaluateOctoShortSessionRuleV1(2, 8000, true, {
      cache_ttl: "1h",
      declared_short_task: true,
      expected_turns_hint: 4,
    });
    assert.equal(short1h.short_1h, true);
    assert.equal(short1h.cache_write_enabled, false);
    const turn6 = evaluateOctoShortSessionRuleV1(6, 8000, false, {
      cache_ttl: "1h",
      declared_short_task: true,
    });
    assert.equal(turn6.cache_write_enabled, true);
  });
});

describe("unified composition engine", () => {
  it("runs L1→L3→L2 and tracks telemetry", async () => {
    const engine = new OctoCompositionEngine();
    const session = engine.newSession("test-session", 10_000);
    const decision = await session.step("grep stack trace and fix flaky test", {
      step_idx: 0,
      tokens_in: 2000,
      tokens_out: 500,
      files_touched_count: 2,
      services_touched_count: 0,
      consecutive_test_failures: 1,
      tool_calls_without_progress: 0,
      reasoning_tokens_by_rung: { [Rung.LOW_LOW]: 120 },
    });
    assert.ok(decision.total_decision_ms >= 0);
    const telem = session.telemetry();
    assert.equal(telem.session_id, "test-session");
    assert.equal(telem.step_count, 1);
    assert.ok(telem.total_cost_usd >= 0);
  });
});

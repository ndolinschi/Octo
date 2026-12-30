import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { clampRemainingTurns, futureCostKeep, MAX_REMAINING_TURNS, PROFILES } from "../src/engine/economics.js";
import { loadBundledConfig, normalizeRouterConfig, resolveOnnxModelPath } from "../src/engine/config.js";
import { getDefaultContextPolicy, clearDefaultContextPolicyForTests } from "../src/engine/layer3.js";
import { PROFILES as P2 } from "../src/engine/economics.js";
import type { PricingProfile } from "../src/engine/economics.js";
import { OctoCompositionEngine } from "../src/engine/session.js";
import { mlSignalSchema, remainingTurnsEstSchema, sessionStateSchema } from "../src/schemas.js";
import { validateRouterBaseUrl } from "../src/router-client.js";
import { verifyBearerAuth } from "../src/http-security.js";

describe("CPU DoS bounds", () => {
  it("clamps remaining turns and finishes futureCostKeep quickly", () => {
    assert.equal(clampRemainingTurns(999_999), MAX_REMAINING_TURNS);
    const p = PROFILES.frontier_200k_cliff!;
    const t0 = performance.now();
    const cost = futureCostKeep(10_000, 50_000, 1000, 500, p);
    assert.ok(performance.now() - t0 < 500);
    assert.ok(Number.isFinite(cost));
  });

  it("schema rejects huge remaining turn estimates", () => {
    assert.throws(() => sessionStateSchema.parse({ ...baseState(), estimated_remaining_turns: 5000 }));
    assert.throws(() => remainingTurnsEstSchema.parse(2000));
    assert.throws(() => remainingTurnsEstSchema.parse(1001));
    assert.throws(() => remainingTurnsEstSchema.parse(-1));
    assert.equal(remainingTurnsEstSchema.parse(0), 0);
  });
});

describe("strict input validation", () => {
  it("validates ml signal probabilities", () => {
    assert.throws(() => mlSignalSchema.parse({ tier: 0, effort: 0, exec_mode: 0, p_low: 2, p_mid: 0, p_high: 0 }));
    mlSignalSchema.parse({ tier: 0, effort: 0, exec_mode: 0, p_low: 0.2, p_mid: 0.3, p_high: 0.5 });
  });

  it("rejects invalid temperatures in config", () => {
    assert.throws(() =>
      normalizeRouterConfig({
        version: "v7",
        temperatures: [0, 1, 1],
      }),
    );
  });
});

describe("path traversal and SHA-256", () => {
  it("rejects onnx filenames with path segments or invalid chars", () => {
    assert.throws(() => normalizeRouterConfig({ version: "v7", onnx_file: "../evil.onnx" }));
    assert.throws(() => normalizeRouterConfig({ version: "v7", onnx_file: "foo/bar.onnx" }));
    assert.throws(() => normalizeRouterConfig({ version: "v7", onnx_file: ".." }));
  });

  it("verifies SHA-256 before returning path", () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-onnx-"));
    const cfg = loadBundledConfig("v7");
    const safeName = "model.onnx";
    const body = Buffer.from("fake-onnx");
    writeFileSync(join(dir, safeName), body);
    const good = {
      ...cfg,
      onnxFile: safeName,
      onnxSha256: createHash("sha256").update(body).digest("hex"),
      onnxBytes: body.length,
    };
    assert.equal(resolveOnnxModelPath(dir, good).endsWith(safeName), true);
    const bad = { ...good, onnxSha256: "0".repeat(64) };
    assert.throws(() => resolveOnnxModelPath(dir, bad));
  });
});

describe("router URL SSRF guard", () => {
  it("allows http/https only", () => {
    assert.equal(validateRouterBaseUrl("http://127.0.0.1:8790"), "http://127.0.0.1:8790");
    assert.throws(() => validateRouterBaseUrl("file:///etc/passwd"));
  });

  it("rejects link-local hosts and embedded credentials", () => {
    assert.throws(() => validateRouterBaseUrl("http://169.254.169.254/latest/meta-data"));
    assert.throws(() => validateRouterBaseUrl("http://user:pass@127.0.0.1:8790/"));
  });
});

describe("concurrent pricing profile isolation", () => {
  it("decide uses per-call profile without mutating shared policy", () => {
    clearDefaultContextPolicyForTests();
    const policy = getDefaultContextPolicy();
    const state = {
      context_tokens: 80_000,
      tool_output_tokens: 20_000,
      maskable_tool_tokens: 5_000,
      stale_turn_ratio: 0.1,
      topic_similarity_drop: 0.1,
      estimated_remaining_turns: 8,
      cache_hit_streak: 2,
      upcoming_tool_tokens: 0,
    };
    const cheap: PricingProfile = { ...P2.haiku_100k_cliff! };
    const frontier: PricingProfile = { ...P2.frontier_200k_cliff! };
    const [a1] = policy.decide(state, cheap);
    const [a2] = policy.decide(state, frontier);
    assert.ok(["keep", "mask_old_tool_outputs", "compact_summarize", "drop_stale_reset", "branch_fresh_subagent"].includes(a1));
    assert.ok(["keep", "mask_old_tool_outputs", "compact_summarize", "drop_stale_reset", "branch_fresh_subagent"].includes(a2));
    assert.equal(policy.defaultProfile.name, "frontier_200k_cliff");
  });
});

describe("bounded session storage", () => {
  it("evicts oldest engine sessions when over cap", () => {
    const engine = new OctoCompositionEngine();
    for (let i = 0; i < 300; i += 1) {
      engine.newSession(`s-${i}`);
    }
    assert.ok(engine.getSession("s-0") === undefined);
    assert.ok(engine.getSession("s-299") !== undefined);
  });
});

describe("auth timing-safe compare", () => {
  it("accepts matching bearer token", () => {
    assert.equal(verifyBearerAuth("Bearer secret-token", "secret-token"), true);
    assert.equal(verifyBearerAuth("Bearer wrong", "secret-token"), false);
  });
});

function baseState() {
  return {
    context_tokens: 10_000,
    tool_output_tokens: 1000,
    maskable_tool_tokens: 500,
    stale_turn_ratio: 0.1,
    topic_similarity_drop: 0.1,
    estimated_remaining_turns: 10,
    cache_hit_streak: 1,
    upcoming_tool_tokens: 0,
  };
}

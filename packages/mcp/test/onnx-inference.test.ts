import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { clearConfigCachesForTests, loadConfigFromDir, resolveOnnxModelPath } from "../src/engine/config.js";
import { clearLoggedFallbackReasonsForTests, deterministicFallbackLogits, Layer1Router } from "../src/engine/layer1.js";
import { clearTokenizerEncodeLocksForTests, createOnnxRunner, inferenceSessionOptions, ortX64QuantPrecisionEnabled } from "../src/engine/onnx.js";
import { createBackend } from "../src/backend.js";

const FIXTURE_DIR = join(import.meta.dirname, "fixtures", "synthetic");

describe("ONNX inference", () => {
  it("inferenceSessionOptions sets x64quantprecision by default", () => {
    const prevQuant = process.env.OCTO_ML_ORT_X64QUANTPRECISION;
    const prevThreads = process.env.OCTO_ML_ORT_THREADS;
    delete process.env.OCTO_ML_ORT_X64QUANTPRECISION;
    delete process.env.OCTO_ML_ORT_THREADS;
    try {
      assert.equal(ortX64QuantPrecisionEnabled(), true);
      const opts = inferenceSessionOptions();
      assert.equal(opts.enableCpuMemArena, true);
      assert.equal(opts.enableMemPattern, false);
      assert.equal(opts.extra?.session?.x64quantprecision, "1");
    } finally {
      if (prevQuant === undefined) {
        delete process.env.OCTO_ML_ORT_X64QUANTPRECISION;
      } else {
        process.env.OCTO_ML_ORT_X64QUANTPRECISION = prevQuant;
      }
      if (prevThreads === undefined) {
        delete process.env.OCTO_ML_ORT_THREADS;
      } else {
        process.env.OCTO_ML_ORT_THREADS = prevThreads;
      }
    }
  });

  it("inferenceSessionOptions omits x64quantprecision when OCTO_ML_ORT_X64QUANTPRECISION=0", () => {
    const prevQuant = process.env.OCTO_ML_ORT_X64QUANTPRECISION;
    const prevThreads = process.env.OCTO_ML_ORT_THREADS;
    process.env.OCTO_ML_ORT_X64QUANTPRECISION = "0";
    delete process.env.OCTO_ML_ORT_THREADS;
    try {
      assert.equal(ortX64QuantPrecisionEnabled(), false);
      const opts = inferenceSessionOptions();
      assert.equal(opts.extra?.session?.x64quantprecision, undefined);
    } finally {
      if (prevQuant === undefined) {
        delete process.env.OCTO_ML_ORT_X64QUANTPRECISION;
      } else {
        process.env.OCTO_ML_ORT_X64QUANTPRECISION = prevQuant;
      }
      if (prevThreads === undefined) {
        delete process.env.OCTO_ML_ORT_THREADS;
      } else {
        process.env.OCTO_ML_ORT_THREADS = prevThreads;
      }
    }
  });

  it("runs real ONNX logits (not deterministic fallback)", async () => {
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    process.env.OCTO_ML_MODELS_DIR = FIXTURE_DIR;
    process.env.OCTO_ML_TOKENIZER_PATH = join(FIXTURE_DIR, "tokenizer.json");
    clearConfigCachesForTests();
    try {
      const router = new Layer1Router(FIXTURE_DIR);
      await router.ready();
      assert.ok(router.onnxV7, "expected v7 ONNX bundle");
      const text = "hello octo route";
      const r = await router.routeAsync(text, { model_version: "v7" });
      assert.equal(r.model_used, "onnx:v7");
      const prefixed = router.v7.textPrefix + text;
      const onnxOut = await router.onnxV7!.infer(prefixed);
      const fb = deterministicFallbackLogits(text);
      assert.notDeepEqual(onnxOut.tl, fb.tl);
      assert.notEqual(r.model_used, "fallback");
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      clearConfigCachesForTests();
    }
  });

  it("ONNX inference is bit-identical across 20 repeated runs (synthetic)", async () => {
    const cfg = loadConfigFromDir(FIXTURE_DIR)!;
    const runner = await createOnnxRunner(FIXTURE_DIR, "v7", cfg, join(FIXTURE_DIR, "tokenizer.json"));
    const text = "hello octo route";
    const baseline = JSON.stringify(await runner.infer(text));
    for (let i = 0; i < 19; i += 1) {
      assert.equal(JSON.stringify(await runner.infer(text)), baseline);
    }
    await runner.release();
  });

  it("concurrent dual-session stress: 200 inputs × 5 interleaved repeats are bit-identical", async () => {
    const cfg = loadConfigFromDir(FIXTURE_DIR)!;
    clearTokenizerEncodeLocksForTests();
    const tok = join(FIXTURE_DIR, "tokenizer.json");
    const [runnerA, runnerB] = await Promise.all([createOnnxRunner(FIXTURE_DIR, "v7", cfg, tok), createOnnxRunner(FIXTURE_DIR, "v7", cfg, tok)]);
    const inputs = Array.from({ length: 200 }, (_, i) => `stress input ${i} octo route token ${i % 11}`);
    const baselines = new Map<string, string>();
    for (const text of inputs) {
      baselines.set(text, JSON.stringify(await runnerA.infer(text)));
    }
    const tasks: Promise<void>[] = [];
    for (let rep = 0; rep < 5; rep += 1) {
      for (let i = 0; i < inputs.length; i += 1) {
        const text = inputs[i]!;
        const runner = (i + rep) % 2 === 0 ? runnerA : runnerB;
        tasks.push(
          (async () => {
            const out = JSON.stringify(await runner.infer(text));
            assert.equal(out, baselines.get(text), `mismatch rep=${rep} i=${i}`);
          })(),
        );
      }
    }
    await Promise.all(tasks);
    await runnerA.release();
    await runnerB.release();
  });

  it("uses explicit fallback with sha_mismatch when production_config has wrong onnx_sha256", async () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-bad-sha-"));
    copyFileSync(join(FIXTURE_DIR, "synthetic_router_int8.onnx"), join(dir, "synthetic_router_int8.onnx"));
    copyFileSync(join(FIXTURE_DIR, "tokenizer.json"), join(dir, "tokenizer.json"));
    copyFileSync(join(FIXTURE_DIR, "production_config.json"), join(dir, "production_config.json"));
    const raw = JSON.parse(readFileSync(join(dir, "production_config.json"), "utf8")) as Record<string, unknown>;
    raw.onnx_sha256 = "0".repeat(64);
    writeFileSync(join(dir, "production_config.json"), JSON.stringify(raw, null, 2));
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    process.env.OCTO_ML_MODELS_DIR = dir;
    process.env.OCTO_ML_TOKENIZER_PATH = join(dir, "tokenizer.json");
    clearConfigCachesForTests();
    clearLoggedFallbackReasonsForTests();
    try {
      const router = new Layer1Router(dir);
      await router.ready();
      assert.equal(router.onnxV7, null);
      assert.match(router.onnxLoadFailure?.message ?? "", /SHA-256 mismatch/i);
      const r = await router.routeAsync("test prompt", { model_version: "v7" });
      assert.equal(r.model_used, "fallback");
      assert.equal(r.fallback_reason, "sha_mismatch");
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      clearConfigCachesForTests();
    }
  });

  it("rejects missing ONNX file at resolve time", () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-no-onnx-"));
    const cfg = loadConfigFromDir(FIXTURE_DIR)!;
    assert.throws(() => resolveOnnxModelPath(dir, cfg), /not found/i);
  });

  it("uses tokenizer_missing fallback when OCTO_ML_TOKENIZER_PATH points to a missing file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-missing-tok-file-"));
    copyFileSync(join(FIXTURE_DIR, "synthetic_router_int8.onnx"), join(dir, "synthetic_router_int8.onnx"));
    copyFileSync(join(FIXTURE_DIR, "production_config.json"), join(dir, "production_config.json"));
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    process.env.OCTO_ML_MODELS_DIR = dir;
    process.env.OCTO_ML_TOKENIZER_PATH = join(dir, "tokenizer-does-not-exist.json");
    clearConfigCachesForTests();
    clearLoggedFallbackReasonsForTests();
    try {
      const router = new Layer1Router(dir);
      await router.ready();
      assert.equal(router.onnxV7, null);
      const r = await router.routeAsync("english only", { model_version: "v7" });
      assert.equal(r.model_used, "fallback");
      assert.equal(r.fallback_reason, "tokenizer_missing");
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      clearConfigCachesForTests();
    }
  });

  it("uses tokenizer_missing fallback when OCTO_ML_TOKENIZER_PATH env is unset", async () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-no-tok-"));
    copyFileSync(join(FIXTURE_DIR, "synthetic_router_int8.onnx"), join(dir, "synthetic_router_int8.onnx"));
    copyFileSync(join(FIXTURE_DIR, "production_config.json"), join(dir, "production_config.json"));
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    process.env.OCTO_ML_MODELS_DIR = dir;
    delete process.env.OCTO_ML_TOKENIZER_PATH;
    clearConfigCachesForTests();
    try {
      const router = new Layer1Router(dir);
      await router.ready();
      const r = await router.routeAsync("english only", { model_version: "v7" });
      assert.equal(r.model_used, "fallback");
      assert.equal(r.fallback_reason, "tokenizer_missing");
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      if (prevTok !== undefined) {
        process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      }
      clearConfigCachesForTests();
    }
  });

  it("MCP routeRequest falls back when ONNX bytes are invalid but hash matches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-mcp-bad-"));
    const body = Buffer.from("tiny");
    const onnxName = "bad.onnx";
    writeFileSync(join(dir, onnxName), body);
    const cfg = {
      version: "v7",
      onnx_file: onnxName,
      onnx_sha256: createHash("sha256").update(body).digest("hex"),
      temperatures: [1, 1, 1],
      presets: { quality_q97: { tau_low: 0.5, tau_mid: 0.5 } },
    };
    writeFileSync(join(dir, "production_config.json"), JSON.stringify(cfg));
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    process.env.OCTO_ML_MODELS_DIR = dir;
    process.env.OCTO_ML_TOKENIZER_PATH = join(FIXTURE_DIR, "tokenizer.json");
    clearConfigCachesForTests();
    try {
      const backend = createBackend();
      const res = await backend.routeRequest({ prompt: "x", model_version: "v7" });
      assert.equal(res.model_used, "fallback");
      assert.notEqual(String(res.model_used).startsWith("onnx:"), true);
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      clearConfigCachesForTests();
    }
  });

  it("throws on non-English prompts when OCTO_ML_REQUIRE_ONNX=1 and v8 is not loaded", async () => {
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    const prevReq = process.env.OCTO_ML_REQUIRE_ONNX;
    process.env.OCTO_ML_MODELS_DIR = FIXTURE_DIR;
    process.env.OCTO_ML_TOKENIZER_PATH = join(FIXTURE_DIR, "tokenizer.json");
    process.env.OCTO_ML_REQUIRE_ONNX = "1";
    clearConfigCachesForTests();
    try {
      const router = new Layer1Router(FIXTURE_DIR);
      await router.ready();
      await assert.rejects(() => router.routeAsync("Привет мир", { model_version: "v7" }), /Non-English/);
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      if (prevReq === undefined) {
        delete process.env.OCTO_ML_REQUIRE_ONNX;
      } else {
        process.env.OCTO_ML_REQUIRE_ONNX = prevReq;
      }
      clearConfigCachesForTests();
    }
  });
});

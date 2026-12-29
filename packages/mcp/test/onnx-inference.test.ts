import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { clearConfigCachesForTests, loadConfigFromDir, resolveOnnxModelPath } from "../src/engine/config.js";
import { deterministicFallbackLogits, Layer1Router } from "../src/engine/layer1.js";
import { createBackend } from "../src/backend.js";

const FIXTURE_DIR = join(import.meta.dirname, "fixtures", "synthetic");

describe("ONNX inference", () => {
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

  it("reports fallback when ONNX SHA-256 mismatches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-bad-sha-"));
    copyFileSync(join(FIXTURE_DIR, "synthetic_router_int8.onnx"), join(dir, "synthetic_router_int8.onnx"));
    copyFileSync(join(FIXTURE_DIR, "production_config.json"), join(dir, "production_config.json"));
    const prevDir = process.env.OCTO_ML_MODELS_DIR;
    const prevTok = process.env.OCTO_ML_TOKENIZER_PATH;
    process.env.OCTO_ML_MODELS_DIR = dir;
    process.env.OCTO_ML_TOKENIZER_PATH = join(FIXTURE_DIR, "tokenizer.json");
    clearConfigCachesForTests();
    try {
      const cfg = loadConfigFromDir(dir)!;
      writeFileSync(join(dir, "production_config.json"), JSON.stringify({ ...JSON.parse(JSON.stringify(cfg)), onnx_sha256: "0".repeat(64) }, null, 2));
      clearConfigCachesForTests();
      const router = new Layer1Router(dir);
      await router.ready();
      assert.equal(router.onnxV7, null);
      const r = await router.routeAsync("test prompt", { model_version: "v7" });
      assert.equal(r.model_used, "fallback");
    } finally {
      process.env.OCTO_ML_MODELS_DIR = prevDir;
      process.env.OCTO_ML_TOKENIZER_PATH = prevTok;
      clearConfigCachesForTests();
    }
  });

  it("rejects missing ONNX file at resolve time", () => {
    const dir = mkdtempSync(join(tmpdir(), "octo-no-onnx-"));
    const cfg = loadConfigFromDir(FIXTURE_DIR)!;
    assert.throws(() => resolveOnnxModelPath(dir, cfg));
  });

  it("MCP routeRequest never labels bad SHA output as onnx", async () => {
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
});

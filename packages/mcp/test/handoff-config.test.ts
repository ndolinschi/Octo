import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { clearConfigCachesForTests, deepMergeConfig, loadConfigFromDir, resolveOnnxModelPath, resolveVersionModelDir } from "../src/engine/config.js";
import { createOnnxRunner } from "../src/engine/onnx.js";

const FIXTURE_DIR = join(import.meta.dirname, "fixtures", "synthetic");

function writePatchOnlyHandoff(dir: string, patch: Record<string, unknown>): void {
  copyFileSync(join(FIXTURE_DIR, "synthetic_router_int8.onnx"), join(dir, "synthetic_router_int8.onnx"));
  mkdirSync(join(dir, "tokenizer"), { recursive: true });
  copyFileSync(join(FIXTURE_DIR, "tokenizer.json"), join(dir, "tokenizer", "tokenizer.json"));
  writeFileSync(join(dir, "config_patch.json"), `${JSON.stringify(patch, null, 2)}\n`);
}

describe("ML handoff config_patch-only dirs", () => {
  it("loads bundled v7 base deep-merged with config_patch.json only", async () => {
    const synth = JSON.parse(readFileSync(join(FIXTURE_DIR, "production_config.json"), "utf8")) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), "octo-patch-only-"));
    writePatchOnlyHandoff(dir, synth);
    clearConfigCachesForTests();
    assert.equal(resolveVersionModelDir(dir, "v7"), dir);
    const cfg = loadConfigFromDir(dir);
    assert.ok(cfg);
    assert.equal(cfg.onnxFile, "synthetic_router_int8.onnx");
    assert.equal(cfg.onnxSha256, synth.onnx_sha256);
    const runner = await createOnnxRunner(dir, "v7", cfg, join(dir, "tokenizer", "tokenizer.json"));
    const out = await runner.infer("hello");
    assert.ok(out.tl.length === 3);
    await runner.release();
  });

  it("rejects tokenizer SHA-256 mismatch from merged patch config", async () => {
    const synth = JSON.parse(readFileSync(join(FIXTURE_DIR, "production_config.json"), "utf8")) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), "octo-bad-tok-sha-"));
    writePatchOnlyHandoff(dir, { ...synth, tokenizer_sha256: "0".repeat(64) });
    clearConfigCachesForTests();
    const cfg = loadConfigFromDir(dir)!;
    await assert.rejects(() => createOnnxRunner(dir, "v7", cfg, join(dir, "tokenizer", "tokenizer.json")), /Tokenizer SHA-256 mismatch/);
  });

  it("rejects ONNX byte size mismatch from merged patch config", () => {
    const synth = JSON.parse(readFileSync(join(FIXTURE_DIR, "production_config.json"), "utf8")) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), "octo-bad-onnx-bytes-"));
    writePatchOnlyHandoff(dir, { ...synth, onnx_bytes: 999_999 });
    clearConfigCachesForTests();
    const cfg = loadConfigFromDir(dir)!;
    assert.throws(() => resolveOnnxModelPath(dir, cfg), /byte size mismatch/i);
  });

  it("deep-merges nested presets without dropping bundled keys", () => {
    const base = { presets: { quality_q97: { tau_low: 0.77, tau_mid: 0.58 }, balanced_q95: { tau_low: 0.48, tau_mid: 0.29 } } };
    const patch = { presets: { quality_q97: { tau_low: 0.8 } } };
    const merged = deepMergeConfig(base, patch) as { presets: Record<string, { tau_low: number; tau_mid: number }> };
    assert.equal(merged.presets.quality_q97!.tau_low, 0.8);
    assert.equal(merged.presets.quality_q97!.tau_mid, 0.58);
    assert.equal(merged.presets.balanced_q95!.tau_low, 0.48);
  });

  it("defaults tokenizer path to tokenizer/tokenizer.json under model dir", async () => {
    const synth = JSON.parse(readFileSync(join(FIXTURE_DIR, "production_config.json"), "utf8")) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), "octo-default-tok-"));
    writePatchOnlyHandoff(dir, synth);
    clearConfigCachesForTests();
    const cfg = loadConfigFromDir(dir)!;
    const tokSha = createHash("sha256")
      .update(readFileSync(join(dir, "tokenizer", "tokenizer.json")))
      .digest("hex");
    assert.equal(cfg.tokenizerSha256, tokSha);
    const runner = await createOnnxRunner(dir, "v7", cfg, join(dir, "tokenizer", "tokenizer.json"));
    await runner.release();
  });
});

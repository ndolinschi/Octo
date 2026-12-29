import assert from "node:assert/strict";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";

import { clearConfigCachesForTests, loadConfigFromDir, presetThresholds, type NormalizedRouterConfig } from "../src/engine/config.js";
import { blendProbs, cascadeEvalLift } from "../src/engine/layer1.js";
import { clearTokenizerEncodeLocksForTests, createOnnxRunner, resolveVersionModelDir, type RouterLogits } from "../src/engine/onnx.js";
import { TIERS } from "../src/engine/types.js";

const PARITY_PATH = process.env.OCTO_ML_PARITY_JSONL;
const MODELS_DIR = process.env.OCTO_ML_MODELS_DIR;
const TOKENIZER_PATH = process.env.OCTO_ML_TOKENIZER_PATH;
const EXPECTED_ROWS = Number.parseInt(process.env.OCTO_ML_PARITY_EXPECTED_ROWS ?? "200", 10);
const PARITY_REPEATS = Number.parseInt(process.env.OCTO_ML_PARITY_REPEATS ?? "3", 10);

function pickField<T>(row: Record<string, unknown>, keys: string[]): T {
  for (const k of keys) {
    if (row[k] !== undefined && row[k] !== null) {
      return row[k] as T;
    }
  }
  throw new Error(`parity row missing one of: ${keys.join(", ")}`);
}

function asNumArray(v: unknown, label: string): number[] {
  if (!Array.isArray(v)) {
    throw new Error(`${label} must be an array`);
  }
  return v.map((x, i) => {
    const n = Number(x);
    if (!Number.isFinite(n)) {
      throw new Error(`${label}[${i}] is not finite`);
    }
    return n;
  });
}

function parseTierIndex(v: unknown): number {
  if (typeof v === "string") {
    const idx = TIERS.indexOf(v as (typeof TIERS)[number]);
    if (idx >= 0) {
      return idx;
    }
    const n = Number(v);
    if (Number.isFinite(n)) {
      return n;
    }
    throw new Error(`invalid tier label: ${v}`);
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    return v;
  }
  throw new Error("tier field must be a number or low|mid|high");
}

async function readJsonl(path: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const rl = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    rows.push(JSON.parse(trimmed) as Record<string, unknown>);
  }
  return rows;
}

function maxAbsDiff(a: number[], b: number[]): number {
  assert.equal(a.length, b.length);
  let m = 0;
  for (let i = 0; i < a.length; i += 1) {
    m = Math.max(m, Math.abs(a[i]! - b[i]!));
  }
  return m;
}

function assertParityOutput(
  out: RouterLogits,
  refTl: number[],
  refDp: number[],
  refEl: number[],
  refEml: number[],
  cfg: NormalizedRouterConfig,
  refTier: number,
  tauLow: number,
  tauMid: number,
  label: string,
): void {
  assert.ok(maxAbsDiff(out.tl, refTl) <= 1e-3, `${label}: tl diff`);
  assert.ok(maxAbsDiff(out.dp, refDp) <= 1e-3, `${label}: dp diff`);
  assert.ok(maxAbsDiff(out.el, refEl) <= 1e-3, `${label}: el diff`);
  assert.ok(maxAbsDiff(out.eml, refEml) <= 1e-3, `${label}: eml diff`);

  const probs = blendProbs(out.tl, out.dp, cfg.temperatures);
  const refProbs = blendProbs(refTl, refDp, cfg.temperatures);
  assert.ok(maxAbsDiff(probs, refProbs) <= 1e-3, `${label}: probability diff`);

  const effortIdx = out.el.indexOf(Math.max(...out.el));
  const tierIdx = cascadeEvalLift(probs, effortIdx, tauLow, tauMid, "v7");
  assert.equal(tierIdx, refTier, `${label}: tier mismatch`);
}

describe("val_parity_200.jsonl ONNX parity", () => {
  it("matches Python reference logits and tiers (env-gated)", async (t) => {
    if (!PARITY_PATH || !MODELS_DIR || !TOKENIZER_PATH) {
      t.skip("Set OCTO_ML_PARITY_JSONL, OCTO_ML_MODELS_DIR, and OCTO_ML_TOKENIZER_PATH to run parity");
      return;
    }
    if (!existsSync(PARITY_PATH)) {
      throw new Error(`OCTO_ML_PARITY_JSONL is set but file not found: ${PARITY_PATH}`);
    }

    clearConfigCachesForTests();
    clearTokenizerEncodeLocksForTests();
    const modelDir = resolveVersionModelDir(MODELS_DIR, "v7");
    const cfgFromDisk = loadConfigFromDir(modelDir);
    assert.ok(cfgFromDisk, `no production_config in ${modelDir}`);
    const cfg = cfgFromDisk;
    const { tau_low: tauLow, tau_mid: tauMid } = presetThresholds(cfg, "quality_q97");
    const runner = await createOnnxRunner(MODELS_DIR, "v7", cfg, TOKENIZER_PATH);
    const runnerB = await createOnnxRunner(MODELS_DIR, "v7", cfg, TOKENIZER_PATH);
    const rows = await readJsonl(PARITY_PATH);
    assert.equal(rows.length, EXPECTED_ROWS, `expected ${EXPECTED_ROWS} parity rows`);

    for (const row of rows) {
      const text = pickField<string>(row, ["text", "prompt", "input", "request_text"]);
      const refTl = asNumArray(pickField(row, ["tl", "tier_logits", "logits_tl"]), "tl");
      const refDp = asNumArray(pickField(row, ["dp", "delta_p", "logits_dp"]), "dp");
      const refEl = asNumArray(pickField(row, ["el", "effort_logits", "logits_el"]), "el");
      const refEml = asNumArray(pickField(row, ["eml", "exec_mode_logits", "execution_mode_logits", "logits_eml"]), "eml");
      const refTier = parseTierIndex(pickField(row, ["tier", "tier_idx", "tier_q97", "tier_index"]));

      for (let r = 0; r < PARITY_REPEATS; r += 1) {
        const out = await runner.infer(text);
        assertParityOutput(out, refTl, refDp, refEl, refEml, cfg, refTier, tauLow, tauMid, `seq r${r}`);
      }

      const concurrent = await Promise.all(Array.from({ length: PARITY_REPEATS }, (_, i) => (i % 2 === 0 ? runner : runnerB).infer(text)));
      concurrent.forEach((out, i) => assertParityOutput(out, refTl, refDp, refEl, refEml, cfg, refTier, tauLow, tauMid, `conc r${i}`));
    }
    await runner.release();
    await runnerB.release();
  });
});

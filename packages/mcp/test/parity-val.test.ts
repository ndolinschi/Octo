import assert from "node:assert/strict";
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";

import { clearConfigCachesForTests, loadConfigFromDir, presetThresholds, resolveTokenizerPath, type NormalizedRouterConfig } from "../src/engine/config.js";
import { blendProbs, cascadeEvalLift } from "../src/engine/layer1.js";
import { clearTokenizerEncodeLocksForTests, createOnnxRunner, resolveVersionModelDir, type RouterLogits } from "../src/engine/onnx.js";
import { TIERS } from "../src/engine/types.js";

const PARITY_PATH = process.env.OCTO_ML_PARITY_JSONL;
const MODELS_DIR = process.env.OCTO_ML_MODELS_DIR;
const TOKENIZER_PATH = process.env.OCTO_ML_TOKENIZER_PATH;
const EXPECTED_ROWS = Number.parseInt(process.env.OCTO_ML_PARITY_EXPECTED_ROWS ?? "200", 10);
const PARITY_REPEATS = Number.parseInt(process.env.OCTO_ML_PARITY_REPEATS ?? "3", 10);

type ParitySummary = {
  rows: number;
  tier_agreement_pct: number;
  tier_mismatches: number;
  max_abs_tl: number;
  max_abs_dp: number;
  max_abs_el: number;
  max_abs_eml: number;
  max_abs_prob: number;
  failures: number;
};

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

async function readJsonlWithMeta(path: string): Promise<{ meta: Record<string, unknown> | null; rows: Record<string, unknown>[] }> {
  const rows: Record<string, unknown>[] = [];
  const rl = createInterface({ input: createReadStream(path, "utf8"), crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    rows.push(JSON.parse(trimmed) as Record<string, unknown>);
  }
  let meta: Record<string, unknown> | null = null;
  if (rows.length > 0 && (rows[0]!._parity_meta === true || rows[0]!.__parity_meta__ === true)) {
    meta = rows.shift()!;
  }
  return { meta, rows };
}

function printParitySummary(summary: ParitySummary, meta: Record<string, unknown> | null): void {
  if (meta) {
    process.stderr.write(`parity env meta: ${JSON.stringify(meta, null, 2)}\n`);
  }
  process.stderr.write(`parity summary: ${JSON.stringify(summary, null, 2)}\n`);
}

function maxAbsDiff(a: number[], b: number[]): number {
  assert.equal(a.length, b.length);
  let m = 0;
  for (let i = 0; i < a.length; i += 1) {
    m = Math.max(m, Math.abs(a[i]! - b[i]!));
  }
  return m;
}

function checkParityOutput(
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
  summary: ParitySummary,
): string | null {
  const dTl = maxAbsDiff(out.tl, refTl);
  const dDp = maxAbsDiff(out.dp, refDp);
  const dEl = maxAbsDiff(out.el, refEl);
  const dEml = maxAbsDiff(out.eml, refEml);
  summary.max_abs_tl = Math.max(summary.max_abs_tl, dTl);
  summary.max_abs_dp = Math.max(summary.max_abs_dp, dDp);
  summary.max_abs_el = Math.max(summary.max_abs_el, dEl);
  summary.max_abs_eml = Math.max(summary.max_abs_eml, dEml);

  const probs = blendProbs(out.tl, out.dp, cfg.temperatures);
  const refProbs = blendProbs(refTl, refDp, cfg.temperatures);
  const dProb = maxAbsDiff(probs, refProbs);
  summary.max_abs_prob = Math.max(summary.max_abs_prob, dProb);

  const effortIdx = out.el.indexOf(Math.max(...out.el));
  const tierIdx = cascadeEvalLift(probs, effortIdx, tauLow, tauMid, "v7");
  if (tierIdx !== refTier) {
    summary.tier_mismatches += 1;
  }

  const tol = 1e-3;
  if (dTl > tol || dDp > tol || dEl > tol || dEml > tol || dProb > tol || tierIdx !== refTier) {
    summary.failures += 1;
    return `${label}: tl=${dTl.toExponential(3)} dp=${dDp.toExponential(3)} el=${dEl.toExponential(3)} eml=${dEml.toExponential(3)} prob=${dProb.toExponential(3)} tier=${tierIdx} vs ${refTier}`;
  }
  return null;
}

describe("val_parity_200.jsonl ONNX parity", () => {
  it("matches Python reference logits and tiers (env-gated)", async (t) => {
    const tokenizerResolved = MODELS_DIR ? resolveTokenizerPath(MODELS_DIR, TOKENIZER_PATH) : TOKENIZER_PATH;
    if (!PARITY_PATH || !MODELS_DIR || !tokenizerResolved) {
      t.skip("Set OCTO_ML_PARITY_JSONL, OCTO_ML_MODELS_DIR, and tokenizer (env or tokenizer/tokenizer.json)");
      return;
    }
    if (!existsSync(PARITY_PATH)) {
      throw new Error(`OCTO_ML_PARITY_JSONL is set but file not found: ${PARITY_PATH}`);
    }

    const summary: ParitySummary = {
      rows: 0,
      tier_agreement_pct: 0,
      tier_mismatches: 0,
      max_abs_tl: 0,
      max_abs_dp: 0,
      max_abs_el: 0,
      max_abs_eml: 0,
      max_abs_prob: 0,
      failures: 0,
    };
    const errors: string[] = [];
    let meta: Record<string, unknown> | null = null;

    try {
      clearConfigCachesForTests();
      clearTokenizerEncodeLocksForTests();
      const modelDir = resolveVersionModelDir(MODELS_DIR, "v7");
      const cfgFromDisk = loadConfigFromDir(modelDir);
      assert.ok(cfgFromDisk, `no production_config in ${modelDir}`);
      const cfg = cfgFromDisk;
      const { tau_low: tauLow, tau_mid: tauMid } = presetThresholds(cfg, "quality_q97");
      const runner = await createOnnxRunner(MODELS_DIR, "v7", cfg, tokenizerResolved);
      const runnerB = await createOnnxRunner(MODELS_DIR, "v7", cfg, tokenizerResolved);
      const parsed = await readJsonlWithMeta(PARITY_PATH);
      meta = parsed.meta;
      const rows = parsed.rows;
      summary.rows = rows.length;

      if (rows.length !== EXPECTED_ROWS) {
        errors.push(`expected ${EXPECTED_ROWS} parity rows, got ${rows.length}`);
      }

      for (const row of rows) {
        const text = pickField<string>(row, ["text", "prompt", "input", "request_text"]);
        const refTl = asNumArray(pickField(row, ["tl", "tier_logits", "logits_tl"]), "tl");
        const refDp = asNumArray(pickField(row, ["dp", "delta_p", "logits_dp"]), "dp");
        const refEl = asNumArray(pickField(row, ["el", "effort_logits", "logits_el"]), "el");
        const refEml = asNumArray(pickField(row, ["eml", "exec_mode_logits", "execution_mode_logits", "logits_eml"]), "eml");
        const refTier = parseTierIndex(pickField(row, ["tier", "tier_idx", "tier_q97", "tier_index"]));

        for (let r = 0; r < PARITY_REPEATS; r += 1) {
          const out = await runner.infer(text);
          const err = checkParityOutput(out, refTl, refDp, refEl, refEml, cfg, refTier, tauLow, tauMid, `seq r${r}`, summary);
          if (err) {
            errors.push(`${text.slice(0, 48)} ${err}`);
          }
        }

        const concurrent = await Promise.all(Array.from({ length: PARITY_REPEATS }, (_, i) => (i % 2 === 0 ? runner : runnerB).infer(text)));
        concurrent.forEach((out, i) => {
          const err = checkParityOutput(out, refTl, refDp, refEl, refEml, cfg, refTier, tauLow, tauMid, `conc r${i}`, summary);
          if (err) {
            errors.push(`${text.slice(0, 48)} ${err}`);
          }
        });
      }

      const checksPerRow = PARITY_REPEATS * 2;
      summary.tier_agreement_pct =
        summary.rows > 0 && checksPerRow > 0 ? (100 * (summary.rows * checksPerRow - summary.tier_mismatches)) / (summary.rows * checksPerRow) : 0;

      await runner.release();
      await runnerB.release();

      if (errors.length > 0) {
        printParitySummary(summary, meta);
        throw new Error(`parity failures (${errors.length}):\n${errors.slice(0, 8).join("\n")}${errors.length > 8 ? "\n..." : ""}`);
      }
      printParitySummary(summary, meta);
    } catch (e) {
      if (errors.length === 0) {
        printParitySummary(summary, meta);
      }
      throw e;
    }
  });
});

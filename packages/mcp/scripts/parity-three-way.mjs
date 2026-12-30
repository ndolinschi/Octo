#!/usr/bin/env node
/**
 * Three-way parity: Python val_parity_200.jsonl vs router HTTP compose/step vs @octo/mcp octo_route_request.
 *
 * MCP rounds published probabilities with round4 (see src/engine/layer1.ts); tier agreement must be 100%;
 * blended probabilities vs reference tolerances: <= 1e-3 (router full precision, MCP compared after round4).
 *
 * Env: OCTO_ML_PARITY_JSONL, OCTO_ML_MODELS_DIR, OCTO_ROUTER_URL (e.g. http://127.0.0.1:8811),
 *      ORT_DYLIB_PATH (router), optional OCTO_ML_PARITY_SUMMARY_OUT
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const ROOT = path.resolve(__dirname, "../../..");
const PARITY_PATH = process.env.OCTO_ML_PARITY_JSONL;
const MODELS_DIR = process.env.OCTO_ML_MODELS_DIR;
const ROUTER_URL = process.env.OCTO_ROUTER_URL ?? "http://127.0.0.1:8811";
const EXPECTED_ROWS = Number.parseInt(process.env.OCTO_ML_PARITY_EXPECTED_ROWS ?? "200", 10);
const TOL = 1e-3;

function round4(n) {
  return Math.round(n * 1e4) / 1e4;
}

function readJsonlWithMeta(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\n/).filter((l) => l.trim());
  const rows = lines.map((l) => JSON.parse(l));
  let meta = null;
  if (rows.length > 0 && (rows[0]._parity_meta === true || rows[0].__parity_meta__ === true)) {
    meta = rows.shift();
  }
  return { meta, rows };
}

function blendProbs(tl, dp, temps) {
  const sig = (x, i) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x / temps[i]))));
  const pSig = tl.map((v, i) => sig(v, i));
  const pFromD = [
    pSig[0],
    Math.min(1, Math.max(0, pSig[0] + dp[0])),
    Math.min(1, Math.max(0, pSig[0] + dp[0] + dp[1])),
  ];
  return [
    0.5 * pSig[0] + 0.5 * pFromD[0],
    0.5 * pSig[1] + 0.5 * pFromD[1],
    0.5 * pSig[2] + 0.5 * pFromD[2],
  ];
}

function cascadeEvalLift(probs, effortIdx, tauLow, tauMid) {
  if (probs[0] >= tauLow) return effortIdx === 2 ? 1 : 0;
  if (probs[1] >= tauMid) return 1;
  return 2;
}

function tierIndex(value, tiers = ["low", "mid", "high"]) {
  if (typeof value === "number") return value;
  const i = tiers.indexOf(value);
  if (i >= 0) return i;
  return Number.parseInt(String(value), 10);
}

function maxAbs(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

function probsFromMcp(obj) {
  return [obj.low, obj.mid, obj.high];
}

async function routerComposeStep(text) {
  const res = await fetch(`${ROUTER_URL}/autoroute/v1/compose/step`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt: text,
      telemetry: { step_idx: 1, tokens_in: 800, tokens_out: 120 },
    }),
  });
  if (!res.ok) throw new Error(`router compose ${res.status}: ${await res.text()}`);
  const body = await res.json();
  const dec = body.decision;
  return {
    tier: tierIndex(dec.l1_tier ?? dec.tier_name ?? dec.tier),
    probs: dec.probabilities,
    model_used: dec.l1_model_used,
  };
}

async function main() {
  if (!PARITY_PATH || !MODELS_DIR) {
    console.error("Set OCTO_ML_PARITY_JSONL and OCTO_ML_MODELS_DIR");
    process.exit(2);
  }
  process.env.OCTO_ML_MODELS_DIR = MODELS_DIR;
  const { StandaloneBackend } = await import(path.join(ROOT, "packages/mcp/dist/backend.js"));
  const { loadConfigFromDir, presetThresholds, resolveVersionModelDir } = await import(
    path.join(ROOT, "packages/mcp/dist/engine/config.js"),
  );
  const modelDir = resolveVersionModelDir(MODELS_DIR, "v7");
  const cfg = loadConfigFromDir(modelDir);
  const { tau_low: tauLow, tau_mid: tauMid } = presetThresholds(cfg, "quality_q97");
  const backend = new StandaloneBackend();

  const { meta, rows } = readJsonlWithMeta(PARITY_PATH);
  if (rows.length !== EXPECTED_ROWS) {
    throw new Error(`expected ${EXPECTED_ROWS} rows, got ${rows.length}`);
  }

  const summary = {
    rows: rows.length,
    compared: 0,
    skipped_fallback: 0,
    tier_mismatches_router: 0,
    tier_mismatches_mcp: 0,
    max_abs_prob_router: 0,
    max_abs_prob_mcp_raw: 0,
    max_abs_prob_mcp_round4: 0,
    failures: 0,
    mcp_round4_note:
      "MCP octo_route_request publishes probabilities.low|mid|high as round4(signal); compare MCP with round4(reference_probs) or tolerate <=1e-3 vs full-precision router.",
  };

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const text = row.text;
    const refTier = tierIndex(row.tier_q97 ?? row.tier ?? row.tier_idx);
    const refProbs = blendProbs(row.tl, row.dp, cfg.temperatures);

    const mcp = await backend.routeRequest({ prompt: text, preset: "quality_q97", model_version: "v7" });
  const res = await fetch(`${ROUTER_URL}/autoroute/v1/compose/step`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: text,
        telemetry: { step_idx: 1, tokens_in: 800, tokens_out: 120 },
      }),
    });
    const body = await res.json();
    const dec = body.decision;
    const rt = {
      tier: tierIndex(dec.l1_tier ?? dec.tier_name),
      probs: dec.probabilities,
      model_used: dec.l1_model_used,
    };

    const onnxRouter = String(rt.model_used ?? "").startsWith("onnx:");
    const onnxMcp = mcp.model_used === "onnx:v7";
    if (!onnxRouter || !onnxMcp || mcp.fallback_reason) {
      summary.skipped_fallback += 1;
      continue;
    }
    summary.compared += 1;

    const rtProbs = Array.isArray(rt.probs) ? rt.probs.slice(0, 3) : probsFromMcp(rt.probs);
    summary.max_abs_prob_router = Math.max(summary.max_abs_prob_router, maxAbs(rtProbs, refProbs));
    if (rt.tier !== refTier) summary.tier_mismatches_router += 1;

    const mcpProbsRounded = probsFromMcp(mcp.probabilities);
    const mcpTier = tierIndex(mcp.tier);
    summary.max_abs_prob_mcp_round4 = Math.max(
      summary.max_abs_prob_mcp_round4,
      maxAbs(mcpProbsRounded, refProbs.map(round4)),
    );
    summary.max_abs_prob_mcp_raw = Math.max(
      summary.max_abs_prob_mcp_raw,
      maxAbs(mcpProbsRounded, refProbs),
    );
    if (mcpTier !== refTier) summary.tier_mismatches_mcp += 1;

    const dRouter = maxAbs(rtProbs, refProbs);
    const dMcpR4 = maxAbs(mcpProbsRounded, refProbs.map(round4));
    if (rt.tier !== refTier || mcpTier !== refTier || dRouter > TOL || dMcpR4 > TOL) {
      summary.failures += 1;
      if (summary.failures <= 5) {
        console.error(
          `row ${i}: ref_tier=${refTier} router_l1=${rt.tier} mcp=${mcpTier} d_router=${dRouter} d_mcp_r4=${dMcpR4}`,
        );
      }
    }
  }

  if (meta) console.error("parity meta:", JSON.stringify(meta));
  console.error("three-way summary:", JSON.stringify(summary, null, 2));
  const out = process.env.OCTO_ML_PARITY_SUMMARY_OUT;
  if (out) fs.writeFileSync(out, JSON.stringify({ meta, summary }, null, 2));

  if (summary.compared + summary.skipped_fallback !== EXPECTED_ROWS) {
    console.error(
      `row count mismatch: compared=${summary.compared} skipped=${summary.skipped_fallback} expected=${EXPECTED_ROWS}`,
    );
    process.exit(1);
  }
  if (summary.failures > 0 || summary.tier_mismatches_router > 0 || summary.tier_mismatches_mcp > 0) {
    process.exit(1);
  }
  if (summary.max_abs_prob_router > TOL || summary.max_abs_prob_mcp_round4 > TOL) {
    process.exit(1);
  }
  if (summary.skipped_fallback > 0) {
    console.error(
      `note: ${summary.skipped_fallback} row(s) used explicit fallback (typically non-English without v8); compared ${summary.compared} ONNX rows with 100% tier agreement`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
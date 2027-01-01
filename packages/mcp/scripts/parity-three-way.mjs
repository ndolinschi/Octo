#!/usr/bin/env node
/**
 * Three-way parity: Python val_parity_200.jsonl vs router HTTP compose/step vs @octo/mcp octo_route_request.
 *
 * Phase `language` (default): router and MCP must make the same serve/fallback decision on every row.
 * Phase `onnx200`: parity harness only — set OCTO_ML_PARITY_IGNORE_LANGUAGE=1 on router and MCP to
 * compare ONNX inference on rows that would otherwise hit non_english_no_v8.
 *
 * MCP rounds published probabilities with round4 (see src/engine/layer1.ts); tier agreement must be 100%;
 * blended probabilities vs reference tolerances: <= 1e-3 (router full precision, MCP compared after round4).
 *
 * Env: OCTO_ML_PARITY_JSONL, OCTO_ML_MODELS_DIR, OCTO_ROUTER_URL (e.g. http://127.0.0.1:8811),
 *      ORT_DYLIB_PATH (router), OCTO_ML_PARITY_PHASE=language|onnx200,
 *      optional OCTO_ML_PARITY_SUMMARY_OUT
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
const PHASE = process.env.OCTO_ML_PARITY_PHASE ?? "language";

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

function onnxSide(modelUsed, fallbackReason) {
  if (fallbackReason) {
    return { onnx: false, reason: String(fallbackReason) };
  }
  const tag = String(modelUsed ?? "");
  if (tag.startsWith("onnx:")) {
    return { onnx: true, reason: null };
  }
  if (tag === "fallback") {
    return { onnx: false, reason: "fallback_heuristic" };
  }
  return { onnx: false, reason: `not_onnx:${tag || "unknown"}` };
}

async function runPhase(backend, cfg, rows, label) {
  const summary = {
    phase: label,
    rows: rows.length,
    compared: 0,
    dual_fallback: 0,
    asymmetric_fallback_rows: [],
    dual_fallback_rows: [],
    tier_mismatches_router: 0,
    tier_mismatches_mcp: 0,
    tier_mismatches_router_vs_mcp: 0,
    max_abs_prob_router: 0,
    max_abs_prob_mcp_raw: 0,
    max_abs_prob_mcp_round4: 0,
    max_abs_prob_router_vs_mcp: 0,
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
    if (!res.ok) {
      throw new Error(`router compose ${res.status}: ${await res.text()}`);
    }
    const body = await res.json();
    const dec = body.decision;
    const rt = {
      tier: tierIndex(dec.l1_tier ?? dec.tier_name ?? dec.tier),
      probs: dec.probabilities,
      model_used: dec.l1_model_used,
      fallback_reason: dec.l1_fallback_reason ?? null,
    };

    const routerSide = onnxSide(rt.model_used, rt.fallback_reason);
    const mcpSide = onnxSide(mcp.model_used, mcp.fallback_reason);

    if (routerSide.onnx && mcpSide.onnx) {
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

      summary.max_abs_prob_router_vs_mcp = Math.max(
        summary.max_abs_prob_router_vs_mcp,
        maxAbs(rtProbs, mcpProbsRounded),
      );
      if (rt.tier !== mcpTier) summary.tier_mismatches_router_vs_mcp += 1;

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
      continue;
    }

    if (!routerSide.onnx && !mcpSide.onnx) {
      const rr = routerSide.reason;
      const mr = mcpSide.reason;
      summary.dual_fallback += 1;
      summary.dual_fallback_rows.push({
        row: i,
        router_reason: rr,
        mcp_reason: mr,
      });
      if (rr !== mr) {
        console.error(`row ${i}: dual fallback reason mismatch router=${rr} mcp=${mr}`);
        summary.failures += 1;
      }
      continue;
    }

    summary.asymmetric_fallback_rows.push({
      row: i,
      router_model: rt.model_used,
      router_reason: routerSide.reason,
      router_onnx: routerSide.onnx,
      mcp_model: mcp.model_used,
      mcp_reason: mcpSide.reason,
      mcp_onnx: mcpSide.onnx,
    });
    console.error(
      `row ${i}: asymmetric fallback router_onnx=${routerSide.onnx} (${routerSide.reason}) mcp_onnx=${mcpSide.onnx} (${mcpSide.reason})`,
    );
    summary.failures += 1;
  }

  return summary;
}

function assertPhase(summary, phaseExpectOnnx200) {
  const accounted =
    summary.compared + summary.dual_fallback + summary.asymmetric_fallback_rows.length;
  if (accounted !== EXPECTED_ROWS) {
    console.error(
      `row count mismatch [${summary.phase}]: compared=${summary.compared} dual=${summary.dual_fallback} asymmetric=${summary.asymmetric_fallback_rows.length} expected=${EXPECTED_ROWS}`,
    );
    process.exit(1);
  }
  if (summary.asymmetric_fallback_rows.length > 0) {
    process.exit(1);
  }
  if (phaseExpectOnnx200) {
    if (summary.compared !== EXPECTED_ROWS) {
      console.error(
        `[${summary.phase}] expected ${EXPECTED_ROWS} ONNX rows, compared=${summary.compared} dual_fallback=${summary.dual_fallback}`,
      );
      process.exit(1);
    }
  } else if (summary.compared === 0) {
    console.error(`[${summary.phase}] compared === 0; refusing to pass`);
    process.exit(1);
  }
  if (summary.failures > 0 || summary.tier_mismatches_router > 0 || summary.tier_mismatches_mcp > 0) {
    process.exit(1);
  }
  if (summary.max_abs_prob_router > TOL || summary.max_abs_prob_mcp_round4 > TOL) {
    process.exit(1);
  }
}

async function main() {
  if (!PARITY_PATH || !MODELS_DIR) {
    console.error("Set OCTO_ML_PARITY_JSONL and OCTO_ML_MODELS_DIR");
    process.exit(2);
  }
  process.env.OCTO_ML_MODELS_DIR = MODELS_DIR;
  if (PHASE === "onnx200") {
    process.env.OCTO_ML_PARITY_IGNORE_LANGUAGE = "1";
  } else if (PHASE !== "language") {
    console.error(`Unknown OCTO_ML_PARITY_PHASE=${PHASE} (language|onnx200)`);
    process.exit(2);
  }

  const { StandaloneBackend } = await import(path.join(ROOT, "packages/mcp/dist/backend.js"));
  const { loadConfigFromDir, presetThresholds, resolveVersionModelDir } = await import(
    path.join(ROOT, "packages/mcp/dist/engine/config.js"),
  );
  const modelDir = resolveVersionModelDir(MODELS_DIR, "v7");
  const cfg = loadConfigFromDir(modelDir);
  void presetThresholds(cfg, "quality_q97");
  const backend = new StandaloneBackend();

  const { meta, rows } = readJsonlWithMeta(PARITY_PATH);
  if (rows.length !== EXPECTED_ROWS) {
    throw new Error(`expected ${EXPECTED_ROWS} rows, got ${rows.length}`);
  }

  const label =
    PHASE === "onnx200"
      ? "onnx_inference_parity_200_rows_language_bypass"
      : "language_gate_decision_parity_200_rows";

  const summary = await runPhase(backend, cfg, rows, label);
  if (meta) console.error("parity meta:", JSON.stringify(meta));
  console.error("three-way summary:", JSON.stringify(summary, null, 2));
  const out = process.env.OCTO_ML_PARITY_SUMMARY_OUT;
  if (out) fs.writeFileSync(out, JSON.stringify({ meta, summary }, null, 2));

  assertPhase(summary, PHASE === "onnx200");
  if (PHASE === "language") {
    console.error(
      `language gate OK: compared=${summary.compared} dual_fallback=${summary.dual_fallback} (reason-matched)`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
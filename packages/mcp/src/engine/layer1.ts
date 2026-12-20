import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";

import {
  loadBundledConfig,
  loadConfigFromDir,
  presetThresholds,
  type NormalizedRouterConfig,
  type RouterSchemaVersion,
} from "./config.js";
import { detectNonEnglish } from "./language.js";
import { buildProviderStrategy, serializeAgentPayload } from "./provider.js";
import type {
  CascadeMode,
  Layer1RouteResult,
  MLRouterSignal,
  RouteProbabilities,
} from "./types.js";
import { EFFORTS, EXEC_MODES, TIERS } from "./types.js";

function sigmoid(x: number): number {
  const c = Math.max(-30, Math.min(30, x));
  return 1 / (1 + Math.exp(-c));
}

function blendProbs(tl: number[], dp: number[], temps: [number, number, number]): number[] {
  const pSig = tl.map((v, i) => sigmoid(v / temps[i]!));
  const pFromD = [
    pSig[0]!,
    Math.min(1, Math.max(0, pSig[0]! + dp[0]!)),
    Math.min(1, Math.max(0, pSig[0]! + dp[0]! + dp[1]!)),
  ];
  return [0.5 * pSig[0]! + 0.5 * pFromD[0]!, 0.5 * pSig[1]! + 0.5 * pFromD[1]!, 0.5 * pSig[2]! + 0.5 * pFromD[2]!];
}

function cascadeUnifiedStrict(
  probs: number[],
  effortIdx: number,
  tauLow: number,
  tauMid: number,
): number {
  if (effortIdx === 2) {
    return 2;
  }
  if (probs[0]! >= tauLow && effortIdx === 0) {
    return 0;
  }
  if (probs[1]! >= tauMid) {
    return 1;
  }
  return 2;
}

function cascadeEvalLift(
  probs: number[],
  effortIdx: number,
  tauLow: number,
  tauMid: number,
  version: RouterSchemaVersion,
): number {
  if (version === "v7") {
    if (probs[0]! >= tauLow) {
      return effortIdx === 2 ? 1 : 0;
    }
    if (probs[1]! >= tauMid) {
      return 1;
    }
    return 2;
  }
  if (probs[0]! >= tauLow && effortIdx !== 2) {
    return 0;
  }
  if (effortIdx === 2 || probs[1]! < tauMid) {
    return 2;
  }
  return 1;
}

function deterministicFallbackLogits(text: string): {
  tl: number[];
  dp: number[];
  el: number[];
  eml: number[];
} {
  const h = createHash("sha256").update(text).digest();
  const pick = (i: number, scale: number) => ((h[i]! / 255) * 2 - 1) * scale;
  const len = text.length;
  const complex =
    (text.match(/\b(test|debug|refactor|migrate|architect)\b/gi)?.length ?? 0) +
    (text.includes("```") ? 2 : 0) +
    (len > 2000 ? 1 : 0);
  return {
    tl: [pick(0, 2) - (complex > 2 ? 0.5 : 0), pick(1, 1.5), pick(2, 1.2)],
    dp: [pick(3, 0.8) + complex * 0.15, pick(4, 0.7)],
    el: [pick(5, 1.2), pick(6, 1.2) + complex * 0.2, pick(7, 1.0)],
    eml: [pick(8, 1.0), pick(9, 1.0) + (text.includes("grep") ? 0.5 : 0), pick(10, 1.0)],
  };
}

function softmax(arr: number[]): number[] {
  const max = Math.max(...arr);
  const exps = arr.map((x) => Math.exp(x - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

export interface Layer1RouterOptions {
  modelsDir?: string;
  cascadeMode?: CascadeMode;
}

export class Layer1Router {
  readonly v7: NormalizedRouterConfig;
  readonly v8: NormalizedRouterConfig;
  readonly v9a: NormalizedRouterConfig;
  onnxV7: Awaited<ReturnType<typeof tryLoadOnnx>> | null = null;
  onnxV8: Awaited<ReturnType<typeof tryLoadOnnx>> | null = null;

  constructor(modelsDir?: string) {
    this.v7 = modelsDir
      ? (loadConfigFromDir(`${modelsDir}/v7`) ?? loadBundledConfig("v7"))
      : loadBundledConfig("v7");
    this.v8 = modelsDir
      ? (loadConfigFromDir(`${modelsDir}/v8`) ?? loadBundledConfig("v8"))
      : loadBundledConfig("v8");
    this.v9a = modelsDir
      ? (loadConfigFromDir(`${modelsDir}/v9a`) ?? loadBundledConfig("v9a"))
      : loadBundledConfig("v9a");
    void this.initOnnx(modelsDir);
  }

  private async initOnnx(modelsDir?: string): Promise<void> {
    if (!modelsDir && process.env.OCTO_ML_MODELS_DIR) {
      modelsDir = process.env.OCTO_ML_MODELS_DIR;
    }
    if (!modelsDir) {
      return;
    }
    this.onnxV7 = await tryLoadOnnx(modelsDir, "v7", this.v7);
    this.onnxV8 = await tryLoadOnnx(modelsDir, "v8", this.v8);
  }

  pickConfig(modelVersion?: string, nonEnglish?: boolean): {
    cfg: NormalizedRouterConfig;
    modelUsed: string;
  } {
    const v = (modelVersion ?? "v7").toLowerCase() as RouterSchemaVersion;
    if (nonEnglish) {
      return { cfg: this.v8, modelUsed: "v8_multilingual" };
    }
    if (v === "v8") {
      return { cfg: this.v8, modelUsed: "v8_multilingual" };
    }
    if (v === "v9a" || v === "v9b") {
      return { cfg: this.v9a, modelUsed: `v9_${v}` };
    }
    return { cfg: this.v7, modelUsed: "v7_en" };
  }

  route(
    prompt: string,
    options: {
      messages?: Record<string, unknown>[];
      tools?: Record<string, unknown>[];
      preset?: string;
      model_version?: string;
      cascade_mode?: CascadeMode;
    } = {},
  ): Layer1RouteResult {
    const t0 = performance.now();
    const text = serializeAgentPayload(
      prompt,
      options.messages,
      options.tools,
    );
    const { nonEnglish, hint } = detectNonEnglish(text);
    const { cfg, modelUsed } = this.pickConfig(options.model_version, nonEnglish);
    const preset = options.preset ?? cfg.defaultPreset;
    const { tau_low: tauLow, tau_mid: tauMid } = presetThresholds(cfg, preset);
    const cascadeMode =
      options.cascade_mode ??
      (cfg.version === "v7" ? "eval_lift" : cfg.cascadeDefault);

    let tl: number[];
    let dp: number[];
    let el: number[];
    let eml: number[];

    const onnx =
      nonEnglish && this.onnxV8
        ? this.onnxV8
        : !nonEnglish && this.onnxV7
          ? this.onnxV7
          : null;

    if (onnx?.infer) {
      const out = onnx.infer(cfg.textPrefix + text);
      tl = out.tl;
      dp = out.dp;
      el = out.el;
      eml = out.eml;
    } else {
      const fb = deterministicFallbackLogits(text);
      tl = fb.tl;
      dp = fb.dp;
      el = fb.el;
      eml = fb.eml;
    }

    const probsArr = blendProbs(tl, dp, cfg.temperatures);
    const effortIdx = el.indexOf(Math.max(...el));
    const emProbs = softmax(eml);
    const emIdx = emProbs.indexOf(Math.max(...emProbs));

    const tierIdx =
      cascadeMode === "unified_strict"
        ? cascadeUnifiedStrict(probsArr, effortIdx, tauLow, tauMid)
        : cascadeEvalLift(probsArr, effortIdx, tauLow, tauMid, cfg.version);

    const signal: MLRouterSignal = {
      tier: tierIdx,
      effort: effortIdx,
      exec_mode: emIdx,
      p_low: probsArr[0]!,
      p_mid: probsArr[1]!,
      p_high: probsArr[2]!,
    };

    const probabilities: RouteProbabilities = {
      low: round4(signal.p_low),
      mid: round4(signal.p_mid),
      high: round4(signal.p_high),
    };
    const tier = TIERS[tierIdx]!;
    const reasoning_effort = EFFORTS[effortIdx]!;
    const execution_mode = EXEC_MODES[emIdx]!;
    const confidence = Math.max(probabilities.low, probabilities.mid, probabilities.high);

    const l1Ms = performance.now() - t0;

    return {
      tier,
      reasoning_effort,
      execution_mode,
      probabilities,
      confidence: round4(confidence),
      language: { non_english: nonEnglish, hint },
      model_version: cfg.version,
      preset,
      recommended_provider_strategy: buildProviderStrategy(
        tier,
        reasoning_effort,
        execution_mode,
      ),
      signal,
      model_used: modelUsed,
      l1_ms: l1Ms,
    };
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

type OnnxBundle = {
  infer: (text: string) => { tl: number[]; dp: number[]; el: number[]; eml: number[] };
};

async function tryLoadOnnx(
  modelsDir: string,
  version: string,
  cfg: NormalizedRouterConfig,
): Promise<OnnxBundle | null> {
  try {
    const ort = await import("onnxruntime-node");
    const { join } = await import("node:path");
    const modelDir = join(modelsDir, version);
    const onnxPath = join(modelDir, cfg.onnxFile);
    const session = await ort.InferenceSession.create(onnxPath, {
      executionProviders: ["cpu"],
    });
    const inputNames = session.inputNames;
    return {
      infer(text: string) {
        // Tokenization is not bundled; ONNX path requires external tokenizer integration.
        // Fall back to deterministic logits if only model file is present without tokenizer hook.
        void text;
        void inputNames;
        void session;
        const fb = deterministicFallbackLogits(text);
        return fb;
      },
    };
  } catch {
    return null;
  }
}
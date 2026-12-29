import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";

import { loadBundledConfig, loadConfigFromDir, presetThresholds, type NormalizedRouterConfig, type RouterSchemaVersion } from "./config.js";
import { detectNonEnglish } from "./language.js";
import { createOnnxRunner, resolveVersionModelDir } from "./onnx.js";
import { buildProviderStrategy, serializeAgentPayload } from "./provider.js";
import type { CascadeMode, Layer1RouteResult, MLRouterSignal, RouteProbabilities } from "./types.js";
import { EFFORTS, EXEC_MODES, TIERS } from "./types.js";

function sigmoid(x: number): number {
  const c = Math.max(-30, Math.min(30, x));
  return 1 / (1 + Math.exp(-c));
}

export function blendProbs(tl: number[], dp: number[], temps: [number, number, number]): number[] {
  const pSig = tl.map((v, i) => sigmoid(v / temps[i]!));
  const pFromD = [pSig[0]!, Math.min(1, Math.max(0, pSig[0]! + dp[0]!)), Math.min(1, Math.max(0, pSig[0]! + dp[0]! + dp[1]!))];
  return [0.5 * pSig[0]! + 0.5 * pFromD[0]!, 0.5 * pSig[1]! + 0.5 * pFromD[1]!, 0.5 * pSig[2]! + 0.5 * pFromD[2]!];
}

export function cascadeUnifiedStrict(probs: number[], effortIdx: number, tauLow: number, tauMid: number): number {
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

export function cascadeEvalLift(probs: number[], effortIdx: number, tauLow: number, tauMid: number, version: RouterSchemaVersion): number {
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

export function deterministicFallbackLogits(text: string): {
  tl: number[];
  dp: number[];
  el: number[];
  eml: number[];
} {
  const h = createHash("sha256").update(text).digest();
  const pick = (i: number, scale: number) => ((h[i]! / 255) * 2 - 1) * scale;
  const len = text.length;
  const complex = (text.match(/\b(test|debug|refactor|migrate|architect)\b/gi)?.length ?? 0) + (text.includes("```") ? 2 : 0) + (len > 2000 ? 1 : 0);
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
  /** When true, missing ONNX or tokenizer throws instead of using heuristic fallback. */
  requireOnnx?: boolean;
}

type OnnxBundle = {
  infer: (text: string) => Promise<{ tl: number[]; dp: number[]; el: number[]; eml: number[] }>;
  release?: () => Promise<void>;
  modelTag: string;
};

export class Layer1Router {
  readonly v7: NormalizedRouterConfig;
  readonly v8: NormalizedRouterConfig;
  readonly v9a: NormalizedRouterConfig;
  onnxV7: OnnxBundle | null = null;
  onnxV8: OnnxBundle | null = null;
  private readonly modelsDir: string | undefined;
  private readonly requireOnnx: boolean;
  private onnxInit: Promise<void> | null = null;
  private onnxLoadError: Error | null = null;

  constructor(modelsDir?: string, options: Layer1RouterOptions = {}) {
    const envDir = process.env.OCTO_ML_MODELS_DIR?.trim();
    const resolvedDir = modelsDir ?? envDir;
    this.modelsDir = resolvedDir;
    this.requireOnnx = options.requireOnnx ?? false;
    this.v7 = resolvedDir ? (loadConfigFromDir(resolveVersionModelDir(resolvedDir, "v7")) ?? loadBundledConfig("v7")) : loadBundledConfig("v7");
    this.v8 = resolvedDir ? (loadConfigFromDir(resolveVersionModelDir(resolvedDir, "v8")) ?? loadBundledConfig("v8")) : loadBundledConfig("v8");
    this.v9a = resolvedDir ? (loadConfigFromDir(`${resolvedDir}/v9a`) ?? loadBundledConfig("v9a")) : loadBundledConfig("v9a");
    this.onnxInit = this.initOnnx();
  }

  /** Wait until optional ONNX backends finish loading (or failed). */
  async ready(): Promise<void> {
    if (this.onnxInit) {
      await this.onnxInit;
    }
  }

  get onnxLoadFailure(): Error | null {
    return this.onnxLoadError;
  }

  private async initOnnx(): Promise<void> {
    if (!this.modelsDir) {
      return;
    }
    const tokenizerPath = process.env.OCTO_ML_TOKENIZER_PATH?.trim();
    if (!tokenizerPath) {
      const err = new Error("OCTO_ML_TOKENIZER_PATH is required when OCTO_ML_MODELS_DIR is set");
      if (this.requireOnnx) {
        this.onnxLoadError = err;
        throw err;
      }
      return;
    }
    try {
      this.onnxV7 = await tryLoadOnnx(this.modelsDir, "v7", this.v7, tokenizerPath);
      this.onnxV8 = await tryLoadOnnx(this.modelsDir, "v8", this.v8, tokenizerPath);
    } catch (e) {
      this.onnxLoadError = e instanceof Error ? e : new Error(String(e));
      if (this.requireOnnx) {
        throw this.onnxLoadError;
      }
    }
  }

  pickConfig(
    modelVersion?: string,
    nonEnglish?: boolean,
  ): {
    cfg: NormalizedRouterConfig;
    schemaLabel: string;
  } {
    const v = (modelVersion ?? "v7").toLowerCase() as RouterSchemaVersion;
    if (nonEnglish) {
      return { cfg: this.v8, schemaLabel: "v8_multilingual" };
    }
    if (v === "v8") {
      return { cfg: this.v8, schemaLabel: "v8_multilingual" };
    }
    if (v === "v9a" || v === "v9b") {
      return { cfg: this.v9a, schemaLabel: `v9_${v}` };
    }
    return { cfg: this.v7, schemaLabel: "v7_en" };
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
    const text = serializeAgentPayload(prompt, options.messages, options.tools);
    const { nonEnglish, hint } = detectNonEnglish(text);
    const { cfg, schemaLabel } = this.pickConfig(options.model_version, nonEnglish);
    const preset = options.preset ?? cfg.defaultPreset;
    const { tau_low: tauLow, tau_mid: tauMid } = presetThresholds(cfg, preset);
    const cascadeMode = options.cascade_mode ?? (cfg.version === "v7" ? "eval_lift" : cfg.cascadeDefault);

    if (this.onnxV7 || this.onnxV8) {
      throw new Error("ONNX is loaded; use routeAsync() for inference");
    }
    if (this.requireOnnx && this.modelsDir) {
      throw this.onnxLoadError ?? new Error("ONNX model is required but not loaded");
    }

    const fb = deterministicFallbackLogits(text);
    const tl = fb.tl;
    const dp = fb.dp;
    const el = fb.el;
    const eml = fb.eml;
    const modelUsed = "fallback";
    void schemaLabel;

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
      recommended_provider_strategy: buildProviderStrategy(tier, reasoning_effort, execution_mode),
      signal,
      model_used: modelUsed,
      l1_ms: l1Ms,
    };
  }

  async routeAsync(
    prompt: string,
    options: {
      messages?: Record<string, unknown>[];
      tools?: Record<string, unknown>[];
      preset?: string;
      model_version?: string;
      cascade_mode?: CascadeMode;
    } = {},
  ): Promise<Layer1RouteResult> {
    await this.ready();
    const t0 = performance.now();
    const text = serializeAgentPayload(prompt, options.messages, options.tools);
    const { nonEnglish, hint } = detectNonEnglish(text);
    const { cfg, schemaLabel } = this.pickConfig(options.model_version, nonEnglish);
    const preset = options.preset ?? cfg.defaultPreset;
    const { tau_low: tauLow, tau_mid: tauMid } = presetThresholds(cfg, preset);
    const cascadeMode = options.cascade_mode ?? (cfg.version === "v7" ? "eval_lift" : cfg.cascadeDefault);

    let tl: number[];
    let dp: number[];
    let el: number[];
    let eml: number[];
    let modelUsed: string;

    const onnx = nonEnglish && this.onnxV8 ? this.onnxV8 : !nonEnglish && this.onnxV7 ? this.onnxV7 : null;
    const prefixed = cfg.textPrefix + text;

    if (onnx) {
      const out = await onnx.infer(prefixed);
      tl = out.tl;
      dp = out.dp;
      el = out.el;
      eml = out.eml;
      modelUsed = onnx.modelTag;
    } else if (this.modelsDir && process.env.OCTO_ML_TOKENIZER_PATH?.trim()) {
      if (this.requireOnnx) {
        throw this.onnxLoadError ?? new Error("ONNX session failed to load");
      }
      const fb = deterministicFallbackLogits(text);
      tl = fb.tl;
      dp = fb.dp;
      el = fb.el;
      eml = fb.eml;
      modelUsed = "fallback";
    } else if (this.modelsDir) {
      if (this.requireOnnx) {
        throw new Error("OCTO_ML_TOKENIZER_PATH is required when OCTO_ML_MODELS_DIR is set");
      }
      const fb = deterministicFallbackLogits(text);
      tl = fb.tl;
      dp = fb.dp;
      el = fb.el;
      eml = fb.eml;
      modelUsed = "fallback";
    } else {
      const fb = deterministicFallbackLogits(text);
      tl = fb.tl;
      dp = fb.dp;
      el = fb.el;
      eml = fb.eml;
      modelUsed = "fallback";
    }
    void schemaLabel;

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
      recommended_provider_strategy: buildProviderStrategy(tier, reasoning_effort, execution_mode),
      signal,
      model_used: modelUsed,
      l1_ms: l1Ms,
    };
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

async function tryLoadOnnx(modelsDir: string, version: string, cfg: NormalizedRouterConfig, tokenizerPath: string): Promise<OnnxBundle | null> {
  try {
    return await createOnnxRunner(modelsDir, version, cfg, tokenizerPath);
  } catch (e) {
    if (process.env.OCTO_ML_REQUIRE_ONNX === "1") {
      throw e;
    }
    return null;
  }
}

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import { Tokenizer } from "tokenizers";

import type { NormalizedRouterConfig } from "./config.js";
import { resolveOnnxModelPath, resolveVersionModelDir } from "./config.js";

export { resolveDefaultTokenizerPath, resolveTokenizerPath, resolveVersionModelDir } from "./config.js";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/** Serialize work per tokenizer path (native encode may not tolerate overlap across sessions). */
const tokenizerEncodeLocks = new Map<string, AsyncMutex>();

export interface RouterLogits {
  tl: number[];
  dp: number[];
  el: number[];
  eml: number[];
}

export function truncateTokenIds(ids: number[], cfg: NormalizedRouterConfig): number[] {
  const { maxLen, headLen, tailLen } = cfg;
  if (ids.length <= maxLen) {
    return ids;
  }
  return [...ids.slice(0, headLen), ...ids.slice(-tailLen)];
}

export function verifyTokenizerFile(tokenizerPath: string, expectedSha256?: string): string {
  const resolved = resolve(tokenizerPath);
  if (!existsSync(resolved)) {
    throw new Error(`Tokenizer file not found: ${tokenizerPath}`);
  }
  const real = realpathSync(resolved);
  if (expectedSha256) {
    if (!SHA256_HEX_RE.test(expectedSha256)) {
      throw new Error("tokenizer_sha256 must be a 64-character hex SHA-256 digest");
    }
    const digest = createHash("sha256").update(readFileSync(real)).digest("hex");
    const a = Buffer.from(digest, "utf8");
    const b = Buffer.from(expectedSha256.toLowerCase(), "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error("Tokenizer SHA-256 mismatch");
    }
  }
  return real;
}

export function loadTokenizer(tokenizerPath: string, cfg: NormalizedRouterConfig): Tokenizer {
  const real = verifyTokenizerFile(tokenizerPath, cfg.tokenizerSha256);
  return Tokenizer.fromFile(real);
}

export function encodeForRouter(tokenizer: Tokenizer, text: string, cfg: NormalizedRouterConfig): number[] {
  const enc = tokenizer.encode(text, { addSpecialTokens: true });
  const ids = Array.from(enc.ids);
  return truncateTokenIds(ids, cfg);
}

type OrtModule = typeof import("onnxruntime-node");
type OrtSessionOptions = NonNullable<Parameters<OrtModule["InferenceSession"]["create"]>[1]>;

type AsyncMutex = <T>(fn: () => Promise<T>) => Promise<T>;

function createAsyncMutex(): AsyncMutex {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

function tokenizerEncodeLock(tokenizerRealPath: string): AsyncMutex {
  let lock = tokenizerEncodeLocks.get(tokenizerRealPath);
  if (!lock) {
    lock = createAsyncMutex();
    tokenizerEncodeLocks.set(tokenizerRealPath, lock);
  }
  return lock;
}

/** Parity with Python reference runs requires single-thread sequential ORT plus x64 int8 precision (see README). */
export function ortX64QuantPrecisionEnabled(): boolean {
  return process.env.OCTO_ML_ORT_X64QUANTPRECISION?.trim() !== "0";
}

function baseInferenceSessionOptions(): OrtSessionOptions {
  const base: OrtSessionOptions = {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
  };
  // Arena on is faster on AVX-512 VNNI / AMX when x64quantprecision is set; arena off alone does not fix int8 drift.
  base.enableCpuMemArena = true;
  base.enableMemPattern = false;
  // ORT x64 int8 kernels without this can drift >1e-3 across sequential runs on some CPUs; tier can still match.
  if (ortX64QuantPrecisionEnabled()) {
    base.extra = { session: { x64quantprecision: "1" } };
  }
  return base;
}

/** Default ORT options: single-thread sequential execution and session.x64quantprecision=1 for logit parity. */
export function inferenceSessionOptions(): OrtSessionOptions {
  const base = baseInferenceSessionOptions();
  const override = process.env.OCTO_ML_ORT_THREADS?.trim();
  if (override) {
    const threads = Number.parseInt(override, 10);
    if (!Number.isFinite(threads) || threads < 1) {
      throw new Error("OCTO_ML_ORT_THREADS must be a positive integer when set");
    }
    return {
      ...base,
      intraOpNumThreads: threads,
      interOpNumThreads: threads,
      executionMode: "parallel",
    };
  }
  return {
    ...base,
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
    executionMode: "sequential",
  };
}

function int64Tensor(ort: OrtModule, values: readonly number[]): InstanceType<OrtModule["Tensor"]> {
  const data = new BigInt64Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    data[i] = BigInt(values[i]!);
  }
  return new ort.Tensor("int64", data, [1, values.length]);
}

function readOutputVector(tensor: { data: ArrayLike<number> | ArrayLike<bigint> }, size: number): number[] {
  const raw = tensor.data;
  const out: number[] = [];
  for (let i = 0; i < size; i += 1) {
    const v = raw[i]!;
    out.push(typeof v === "bigint" ? Number(v) : v);
  }
  return out;
}

export async function createOnnxRunner(
  modelsDir: string,
  version: string,
  cfg: NormalizedRouterConfig,
  tokenizerPath: string,
): Promise<{
  infer: (text: string) => Promise<RouterLogits>;
  release: () => Promise<void>;
  modelTag: string;
}> {
  const ort = await import("onnxruntime-node");
  const modelDir = resolveVersionModelDir(modelsDir, version);
  const onnxPath = resolveOnnxModelPath(modelDir, cfg);
  const tokenizerRealPath = verifyTokenizerFile(tokenizerPath, cfg.tokenizerSha256);
  const tokenizer = Tokenizer.fromFile(tokenizerRealPath);
  const session = await ort.InferenceSession.create(onnxPath, inferenceSessionOptions());
  const sessionMutex = createAsyncMutex();
  const encodeMutex = tokenizerEncodeLock(tokenizerRealPath);

  const wantsTokenType = session.inputNames.includes("token_type_ids");
  const inputNames = new Set(session.inputNames);

  async function inferOnce(text: string): Promise<RouterLogits> {
    const ids = await encodeMutex(() => Promise.resolve(encodeForRouter(tokenizer, text, cfg)));

    const feeds: Record<string, InstanceType<OrtModule["Tensor"]>> = {};
    if (!inputNames.has("input_ids")) {
      throw new Error("ONNX session missing input_ids");
    }
    feeds.input_ids = int64Tensor(ort, ids);
    if (inputNames.has("attention_mask")) {
      const mask = new Array<number>(ids.length);
      mask.fill(1);
      feeds.attention_mask = int64Tensor(ort, mask);
    }
    if (wantsTokenType && inputNames.has("token_type_ids")) {
      const zeros = new Array<number>(ids.length);
      zeros.fill(0);
      feeds.token_type_ids = int64Tensor(ort, zeros);
    }

    const outputs = await session.run(feeds);
    const ordered = session.outputNames.map((name) => outputs[name]!);

    if (ordered.length < 3) {
      throw new Error(`ONNX model expected at least 3 outputs, got ${ordered.length}`);
    }

    const pick = (canonical: string, index: number, size: number): number[] => {
      const named = outputs[canonical] as { data: ArrayLike<number> | ArrayLike<bigint> } | undefined;
      if (named) {
        return readOutputVector(named, size);
      }
      if (ordered[index]) {
        return readOutputVector(ordered[index] as { data: ArrayLike<number> | ArrayLike<bigint> }, size);
      }
      throw new Error(`ONNX output missing: ${canonical} (index ${index})`);
    };

    const tl = pick("tl", 0, 3);
    const dp = pick("dp", 1, 2);
    const el = pick("el", 2, 3);
    const eml = ordered.length >= 4 || outputs.eml ? pick("eml", 3, 3) : [0, 0, 0];

    return { tl, dp, el, eml };
  }

  async function infer(text: string): Promise<RouterLogits> {
    return sessionMutex(() => inferOnce(text));
  }

  return {
    infer,
    modelTag: `onnx:${version}`,
    async release() {
      await sessionMutex(async () => {
        await session.release();
      });
    },
  };
}

export function clearTokenizerEncodeLocksForTests(): void {
  tokenizerEncodeLocks.clear();
}

import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = dirname(fileURLToPath(import.meta.url));

export type RouterSchemaVersion = "v7" | "v8" | "v9a" | "v9b";

export interface NormalizedRouterConfig {
  version: RouterSchemaVersion;
  maxLen: number;
  headLen: number;
  tailLen: number;
  temperatures: [number, number, number];
  textPrefix: string;
  padTokenId: number;
  onnxFile: string;
  onnxSha256?: string | undefined;
  onnxBytes?: number | undefined;
  tokenizerSha256?: string | undefined;
  defaultPreset: string;
  presets: Record<string, { tau_low: number; tau_mid: number }>;
  cascadeDefault: "unified_strict" | "eval_lift";
}

type RawConfig = Record<string, unknown>;

const ONNX_FILE_RE = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

const bundledCache = new Map<string, NormalizedRouterConfig>();
const dirConfigCache = new Map<string, NormalizedRouterConfig | null>();

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

function parseTemperatures(raw: unknown): [number, number, number] {
  if (!Array.isArray(raw) || raw.length < 3) {
    return [1, 1, 1];
  }
  const out: [number, number, number] = [num(raw[0], 1), num(raw[1], 1), num(raw[2], 1)];
  for (const t of out) {
    if (!(t > 0 && Number.isFinite(t))) {
      throw new Error("temperatures must be finite numbers > 0");
    }
  }
  return out;
}

function parsePresets(raw: RawConfig): Record<string, { tau_low: number; tau_mid: number }> {
  const out: Record<string, { tau_low: number; tau_mid: number }> = {};
  const sources = [raw.presets, raw.presets_val_tuned, raw.presets_val] as const;
  for (const src of sources) {
    if (!src || typeof src !== "object") {
      continue;
    }
    for (const [k, v] of Object.entries(src)) {
      if (v && typeof v === "object" && "tau_low" in v && "tau_mid" in v) {
        const o = v as { tau_low: unknown; tau_mid: unknown };
        out[k] = { tau_low: num(o.tau_low, 0.5), tau_mid: num(o.tau_mid, 0.5) };
      }
    }
  }
  if (Object.keys(out).length === 0) {
    out.quality_q97 = { tau_low: 0.77, tau_mid: 0.58 };
    out.balanced_q95 = { tau_low: 0.48, tau_mid: 0.29 };
    out.strict_q98 = { tau_low: 0.73, tau_mid: 0.65 };
  }
  return out;
}

export function normalizeRouterConfig(raw: RawConfig): NormalizedRouterConfig {
  const versionRaw = str(raw.version, "v7");
  const version = (["v7", "v8", "v9a", "v9b"].includes(versionRaw) ? versionRaw : "v7") as RouterSchemaVersion;

  const maxLen = num(raw.max_length, num(raw.max_len, 512));
  const headLen = num(raw.head_tokens, num(raw.head_len, 160));
  const tailLen = num(raw.tail_tokens, num(raw.tail_len, Math.max(0, maxLen - headLen)));

  const temperatures = parseTemperatures(raw.temperatures);

  const cascadeRaw = str(raw.cascade_mode, "");
  const cascadeDefault = cascadeRaw === "eval_lift" || version === "v7" ? "eval_lift" : "unified_strict";

  const onnxFile = str(raw.onnx_file, `octo_router_${version}_int8.onnx`);
  validateOnnxFileName(onnxFile);

  let onnxSha256: string | undefined;
  if (typeof raw.onnx_sha256 === "string") {
    const digest = raw.onnx_sha256.toLowerCase();
    if (!SHA256_HEX_RE.test(digest)) {
      throw new Error("onnx_sha256 must be a 64-character hex SHA-256 digest");
    }
    onnxSha256 = digest;
  }

  let tokenizerSha256: string | undefined;
  if (typeof raw.tokenizer_sha256 === "string") {
    const digest = raw.tokenizer_sha256.toLowerCase();
    if (!SHA256_HEX_RE.test(digest)) {
      throw new Error("tokenizer_sha256 must be a 64-character hex SHA-256 digest");
    }
    tokenizerSha256 = digest;
  }

  return {
    version,
    maxLen,
    headLen,
    tailLen,
    temperatures,
    textPrefix: str(raw.text_prefix, ""),
    padTokenId: num(raw.pad_token_id, 0),
    onnxFile,
    onnxSha256,
    onnxBytes: typeof raw.onnx_bytes === "number" && raw.onnx_bytes > 0 ? raw.onnx_bytes : undefined,
    tokenizerSha256,
    defaultPreset: str(raw.default_preset, "quality_q97"),
    presets: parsePresets(raw),
    cascadeDefault,
  };
}

export function validateOnnxFileName(onnxFile: string): void {
  if (onnxFile === "." || onnxFile === ".." || !ONNX_FILE_RE.test(onnxFile)) {
    throw new Error(`Invalid onnx_file name: ${onnxFile}`);
  }
  if (basename(onnxFile) !== onnxFile) {
    throw new Error(`Invalid onnx_file name: ${onnxFile}`);
  }
}

function readJsonFile(path: string): RawConfig {
  const raw = JSON.parse(readFileSync(path, "utf8")) as RawConfig;
  return raw;
}

export function loadBundledConfig(which: "v7" | "v8" | "v9a"): NormalizedRouterConfig {
  const cached = bundledCache.get(which);
  if (cached) {
    return cached;
  }
  const file = which === "v7" ? "production_config_v7.json" : which === "v8" ? "production_config_v8.json" : "router_config_v9a.json";
  const path = join(pkgDir, "..", "data", file);
  const cfg = normalizeRouterConfig(readJsonFile(path));
  bundledCache.set(which, cfg);
  return cfg;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function deepMergeConfig(base: RawConfig, patch: RawConfig): RawConfig {
  const out: RawConfig = { ...base };
  for (const [key, patchVal] of Object.entries(patch)) {
    const baseVal = out[key];
    if (isPlainObject(baseVal) && isPlainObject(patchVal)) {
      out[key] = deepMergeConfig(baseVal, patchVal);
    } else {
      out[key] = patchVal;
    }
  }
  return out;
}

function mergeConfigPatch(modelDir: string, raw: RawConfig): RawConfig {
  const patchPath = join(modelDir, "config_patch.json");
  if (!existsSync(patchPath)) {
    return raw;
  }
  const patch = readJsonFile(patchPath);
  return deepMergeConfig(raw, patch);
}

function bundledRawConfig(which: "v7" | "v8" | "v9a"): RawConfig {
  const file = which === "v7" ? "production_config_v7.json" : which === "v8" ? "production_config_v8.json" : "router_config_v9a.json";
  return readJsonFile(join(pkgDir, "..", "data", file));
}

function bundledBaseForPatch(patch: RawConfig): RawConfig {
  const versionRaw = str(patch.version, "v7");
  if (versionRaw === "v8") {
    return bundledRawConfig("v8");
  }
  if (versionRaw === "v9a" || versionRaw === "v9b") {
    return bundledRawConfig("v9a");
  }
  return bundledRawConfig("v7");
}

export function modelDirHasConfig(modelDir: string): boolean {
  return (
    existsSync(join(modelDir, "production_config.json")) || existsSync(join(modelDir, "router_config.json")) || existsSync(join(modelDir, "config_patch.json"))
  );
}

export function configAppliesToVersion(requested: string, cfg: NormalizedRouterConfig): boolean {
  const r = requested.toLowerCase();
  if (r === cfg.version) {
    return true;
  }
  if ((r === "v9a" || r === "v9b") && (cfg.version === "v9a" || cfg.version === "v9b")) {
    return true;
  }
  return false;
}

export function resolveVersionModelDir(modelsDir: string, version: string): string {
  const root = resolve(modelsDir);
  if (modelDirHasConfig(root)) {
    const cfg = loadConfigFromDir(root);
    if (cfg && configAppliesToVersion(version, cfg)) {
      return root;
    }
  }
  const versioned = resolve(root, version);
  if (modelDirHasConfig(versioned)) {
    const cfg = loadConfigFromDir(versioned);
    if (cfg && configAppliesToVersion(version, cfg)) {
      return versioned;
    }
  }
  return versioned;
}

/** Default tokenizer layout for ML handoff dirs (unless OCTO_ML_TOKENIZER_PATH is set). */
export function resolveDefaultTokenizerPath(modelDir: string): string | undefined {
  const base = resolve(modelDir);
  for (const rel of ["tokenizer/tokenizer.json", "tokenizer.json"]) {
    const candidate = join(base, rel);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveTokenizerPath(modelDir: string, explicitEnv?: string): string | undefined {
  const trimmed = explicitEnv?.trim();
  if (trimmed) {
    return trimmed;
  }
  return resolveDefaultTokenizerPath(resolveVersionModelDir(modelDir, "v7"));
}

export function loadConfigFromDir(modelDir: string): NormalizedRouterConfig | null {
  const cached = dirConfigCache.get(modelDir);
  if (cached !== undefined) {
    return cached;
  }
  let result: NormalizedRouterConfig | null = null;
  const dir = resolve(modelDir);
  for (const name of ["production_config.json", "router_config.json"]) {
    const path = join(dir, name);
    if (existsSync(path)) {
      result = normalizeRouterConfig(mergeConfigPatch(dir, readJsonFile(path)));
      break;
    }
  }
  if (!result) {
    const patchPath = join(dir, "config_patch.json");
    if (existsSync(patchPath)) {
      const patch = readJsonFile(patchPath);
      const merged = deepMergeConfig(bundledBaseForPatch(patch), patch);
      result = normalizeRouterConfig(merged);
    }
  }
  dirConfigCache.set(modelDir, result);
  return result;
}

export function allowOnnxSha256Skip(): boolean {
  return process.env.OCTO_ML_SKIP_ONNX_SHA256 === "1";
}

export function resolveOnnxModelPath(modelDir: string, cfg: NormalizedRouterConfig): string {
  validateOnnxFileName(cfg.onnxFile);
  const base = resolve(modelDir);
  const onnxPath = resolve(base, cfg.onnxFile);
  if (!existsSync(onnxPath)) {
    throw new Error(`ONNX file not found: ${onnxPath}`);
  }
  const realBase = realpathSync(base);
  const realOnnx = realpathSync(onnxPath);
  if (realOnnx !== realBase && !realOnnx.startsWith(`${realBase}${sep}`)) {
    throw new Error("ONNX path escapes model directory (symlink)");
  }

  const skipSha = allowOnnxSha256Skip();
  if (!skipSha) {
    if (!cfg.onnxSha256 || !SHA256_HEX_RE.test(cfg.onnxSha256)) {
      throw new Error("onnx_sha256 is required when loading ONNX (set OCTO_ML_SKIP_ONNX_SHA256=1 to skip in dev)");
    }
    const digest = createHash("sha256").update(readFileSync(realOnnx)).digest("hex");
    const a = Buffer.from(digest, "utf8");
    const b = Buffer.from(cfg.onnxSha256, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new Error("ONNX SHA-256 mismatch");
    }
    if (cfg.onnxBytes !== undefined && cfg.onnxBytes > 0) {
      const bytes = readFileSync(realOnnx).length;
      if (bytes !== cfg.onnxBytes) {
        throw new Error(`ONNX byte size mismatch: expected ${cfg.onnxBytes}, got ${bytes}`);
      }
    }
  }
  return realOnnx;
}

export function presetThresholds(cfg: NormalizedRouterConfig, preset: string): { tau_low: number; tau_mid: number } {
  return cfg.presets[preset] ?? cfg.presets[cfg.defaultPreset] ?? { tau_low: 0.5, tau_mid: 0.5 };
}

export function exportPresetResource(): Record<string, unknown> {
  return {
    v7: loadBundledConfig("v7").presets,
    v8: loadBundledConfig("v8").presets,
    v9a: loadBundledConfig("v9a").presets,
    pricing_profiles: ["frontier_200k_cliff", "flat_1m_no_cliff", "gpt6_272k_cliff", "haiku_100k_cliff"],
  };
}

export function clearConfigCachesForTests(): void {
  bundledCache.clear();
  dirConfigCache.clear();
}

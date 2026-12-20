import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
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
  defaultPreset: string;
  presets: Record<string, { tau_low: number; tau_mid: number }>;
  cascadeDefault: "unified_strict" | "eval_lift";
}

type RawConfig = Record<string, unknown>;

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

function parsePresets(raw: RawConfig): Record<string, { tau_low: number; tau_mid: number }> {
  const out: Record<string, { tau_low: number; tau_mid: number }> = {};
  const sources = [
    raw.presets,
    raw.presets_val_tuned,
    raw.presets_val,
  ] as const;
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
  const version = (
    ["v7", "v8", "v9a", "v9b"].includes(versionRaw) ? versionRaw : "v7"
  ) as RouterSchemaVersion;

  const maxLen = num(raw.max_length, num(raw.max_len, 512));
  const headLen = num(raw.head_tokens, num(raw.head_len, 160));
  const tailLen = num(raw.tail_tokens, num(raw.tail_len, Math.max(0, maxLen - headLen)));

  const tempsRaw = raw.temperatures;
  const temperatures: [number, number, number] = Array.isArray(tempsRaw) && tempsRaw.length >= 3
    ? [num(tempsRaw[0], 1), num(tempsRaw[1], 1), num(tempsRaw[2], 1)]
    : [1, 1, 1];

  const cascadeRaw = str(raw.cascade_mode, "");
  const cascadeDefault =
    cascadeRaw === "eval_lift" || version === "v7" ? "eval_lift" : "unified_strict";

  return {
    version,
    maxLen,
    headLen,
    tailLen,
    temperatures,
    textPrefix: str(raw.text_prefix, ""),
    padTokenId: num(raw.pad_token_id, 0),
    onnxFile: str(raw.onnx_file, `octo_router_${version}_int8.onnx`),
    onnxSha256: typeof raw.onnx_sha256 === "string" ? raw.onnx_sha256 : undefined,
    defaultPreset: str(raw.default_preset, "quality_q97"),
    presets: parsePresets(raw),
    cascadeDefault,
  };
}

export function loadBundledConfig(which: "v7" | "v8" | "v9a"): NormalizedRouterConfig {
  const file =
    which === "v7"
      ? "production_config_v7.json"
      : which === "v8"
        ? "production_config_v8.json"
        : "router_config_v9a.json";
  const path = join(pkgDir, "..", "data", file);
  const raw = JSON.parse(readFileSync(path, "utf8")) as RawConfig;
  return normalizeRouterConfig(raw);
}

export function loadConfigFromDir(modelDir: string): NormalizedRouterConfig | null {
  for (const name of ["production_config.json", "router_config.json"]) {
    const path = join(modelDir, name);
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, "utf8")) as RawConfig;
      return normalizeRouterConfig(raw);
    }
  }
  return null;
}

export function presetThresholds(
  cfg: NormalizedRouterConfig,
  preset: string,
): { tau_low: number; tau_mid: number } {
  return cfg.presets[preset] ?? cfg.presets[cfg.defaultPreset] ?? { tau_low: 0.5, tau_mid: 0.5 };
}

export function exportPresetResource(): Record<string, unknown> {
  return {
    v7: loadBundledConfig("v7").presets,
    v8: loadBundledConfig("v8").presets,
    v9a: loadBundledConfig("v9a").presets,
    pricing_profiles: [
      "frontier_200k_cliff",
      "flat_1m_no_cliff",
      "gpt6_272k_cliff",
      "haiku_100k_cliff",
    ],
  };
}
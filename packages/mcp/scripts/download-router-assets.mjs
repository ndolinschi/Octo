#!/usr/bin/env node
/**
 * Download router ONNX + tokenizer with SHA-256 verification against production config.
 *
 * Usage:
 *   OCTO_ML_ONNX_URL=https://... OCTO_ML_TOKENIZER_URL=https://... \
 *     node packages/mcp/scripts/download-router-assets.mjs --out ./models/v7
 *
 * Local paths (no HTTP):
 *   OCTO_ML_ONNX_SRC=/path/to/model.onnx OCTO_ML_TOKENIZER_SRC=/path/to/tokenizer.json \
 *     node packages/mcp/scripts/download-router-assets.mjs --out ./models/v7
 */
import { createHash } from "node:crypto";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";

function parseArgs(argv) {
  let out = null;
  let config = null;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--out") {
      out = argv[++i];
    } else if (argv[i] === "--config") {
      config = argv[++i];
    }
  }
  if (!out) {
    throw new Error("--out <directory> is required");
  }
  return { out: resolve(out), config };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function fetchTo(url, dest) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`download failed ${res.status} ${url}`);
  }
  await pipeline(res.body, createWriteStream(dest));
}

async function materialize({ url, src }, dest) {
  if (src) {
    copyFileSync(resolve(src), dest);
    return;
  }
  if (url) {
    await fetchTo(url, dest);
    return;
  }
  throw new Error("provide URL or local path env for asset");
}

function requireHex(name, value) {
  if (!value || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${name} missing or not a 64-char hex SHA-256 (pending ML Bot config_patch.json)`);
  }
  return value;
}

async function main() {
  const { out, config: configArg } = parseArgs(process.argv);
  mkdirSync(out, { recursive: true });

  const configPath = configArg
    ? resolve(configArg)
    : fileURLToPath(new URL("../src/data/production_config_v7.json", import.meta.url));
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  const patchPath = join(out, "config_patch.json");
  const patch = existsSync(patchPath) ? JSON.parse(readFileSync(patchPath, "utf8")) : {};
  const cfg = { ...raw, ...patch };

  const onnxFile = cfg.onnx_file ?? "octo_router_v7_int8.onnx";
  const onnxSha = requireHex("onnx_sha256", cfg.onnx_sha256);
  const tokSha = requireHex("tokenizer_sha256", cfg.tokenizer_sha256);
  const onnxBytes = cfg.onnx_bytes;

  const onnxDest = join(out, basename(onnxFile));
  const tokDest = join(out, "tokenizer.json");

  await materialize(
    { url: process.env.OCTO_ML_ONNX_URL, src: process.env.OCTO_ML_ONNX_SRC ?? process.argv.find((a) => a.endsWith(".onnx")) },
    onnxDest,
  );
  await materialize(
    {
      url: process.env.OCTO_ML_TOKENIZER_URL,
      src: process.env.OCTO_ML_TOKENIZER_SRC,
    },
    tokDest,
  );

  const onnxDigest = sha256File(onnxDest);
  if (onnxDigest !== onnxSha) {
    throw new Error(`ONNX SHA-256 mismatch: expected ${onnxSha}, got ${onnxDigest}`);
  }
  if (typeof onnxBytes === "number" && onnxBytes > 0) {
    const size = readFileSync(onnxDest).length;
    if (size !== onnxBytes) {
      throw new Error(`ONNX byte size mismatch: expected ${onnxBytes}, got ${size}`);
    }
  }
  const tokDigest = sha256File(tokDest);
  if (tokDigest !== tokSha) {
    throw new Error(`Tokenizer SHA-256 mismatch: expected ${tokSha}, got ${tokDigest}`);
  }

  const shipped = {
    ...cfg,
    onnx_file: basename(onnxFile),
    onnx_sha256: onnxDigest,
    tokenizer_sha256: tokDigest,
  };
  writeFileSync(join(out, "production_config.json"), `${JSON.stringify(shipped, null, 2)}\n`);
  process.stdout.write(`Verified assets in ${out}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
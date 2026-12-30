#!/usr/bin/env node
/**
 * Computes the semver and Git tag for continuous macOS desktop releases from `main`.
 * Patch comes from the workflow run number (strictly increasing per workflow file).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

export function mainDesktopReleaseVersion({ baseVersion, runNumber, shortSha }) {
  if (typeof baseVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(baseVersion)) {
    throw new Error(`invalid baseVersion (expected MAJOR.MINOR.PATCH): ${String(baseVersion)}`);
  }
  const run = Number(runNumber);
  if (!Number.isInteger(run) || run < 1) {
    throw new Error(`invalid runNumber (expected positive integer): ${String(runNumber)}`);
  }
  if (typeof shortSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(shortSha)) {
    throw new Error(`invalid shortSha: ${String(shortSha)}`);
  }
  const [major, minor] = baseVersion.split(".");
  const version = `${major}.${minor}.${run}`;
  const tag = `v${version}+${shortSha.toLowerCase()}`;
  return { version, tag };
}

/** Semver precedence for updater acceptance (numeric major/minor/patch only). */
export function isSemverNewer(candidate, current) {
  const parse = (v) => {
    const core = String(v).replace(/^v/i, "").split("+")[0]?.split("-")[0] ?? "";
    const parts = core.split(".").map((p) => Number(p));
    if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) return null;
    return parts;
  };
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function readTauriBaseVersion(root = REPO_ROOT) {
  const raw = readFileSync(join(root, "apps/desktop/src-tauri/tauri.conf.json"), "utf8");
  const conf = JSON.parse(raw);
  const v = conf.version;
  if (typeof v !== "string") throw new Error("tauri.conf.json missing version");
  return v;
}

function cli() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes("--help")) {
    process.stdout.write(
      "Usage: desktop-release-version.mjs [--base 0.2.0 | --from-repo] --run <n> --sha <shortSha> [--json]\n",
    );
    return;
  }
  const runNumber = get("--run");
  const shortSha = get("--sha");
  const base = get("--base") ?? (args.includes("--from-repo") ? readTauriBaseVersion() : undefined);
  if (!base || !runNumber || !shortSha) {
    throw new Error("need --run, --sha, and --base or --from-repo");
  }
  const out = mainDesktopReleaseVersion({ baseVersion: base, runNumber, shortSha });
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  }
  for (const [k, v] of Object.entries(out)) process.stdout.write(`${k}=${v}\n`);
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === join(process.argv[1]);
if (invoked) {
  try {
    cli();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
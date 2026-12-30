#!/usr/bin/env node
/**
 * Builds Tauri static updater manifest (latest.json) for a published GitHub release tag.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { isCliEntry } from "./is-cli.mjs";

export function buildLatestJson({ version, notes, pubDate, darwinAarch64 }) {
  if (!version || !darwinAarch64?.url || !darwinAarch64.signature) {
    throw new Error("latest.json requires version and darwin-aarch64 url + signature");
  }
  return {
    version,
    notes: notes ?? "",
    pub_date: pubDate ?? new Date().toISOString(),
    platforms: {
      "darwin-aarch64": {
        signature: darwinAarch64.signature.trim(),
        url: darwinAarch64.url,
      },
    },
  };
}

function cli() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const version = get("--version");
  const notesFile = get("--notes-file");
  const sigFile = get("--sig");
  const url = get("--url");
  const out = get("--out") ?? "latest.json";
  if (!version || !sigFile || !url) throw new Error("need --version, --sig, --url");
  const notes = notesFile ? readFileSync(notesFile, "utf8") : "";
  const signature = readFileSync(sigFile, "utf8");
  const json = buildLatestJson({ version, notes, darwinAarch64: { url, signature } });
  writeFileSync(out, `${JSON.stringify(json, null, 2)}\n`);
}

if (isCliEntry(import.meta.url)) {
  try {
    cli();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
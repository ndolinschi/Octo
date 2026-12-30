#!/usr/bin/env node
/**
 * Git compare range for main desktop release notes.
 */
import { execFileSync } from "node:child_process";
import { isCliEntry } from "./is-cli.mjs";

const ZERO = "0000000000000000000000000000000000000000";

/** @returns {string} range like `abc...def` for `gh api compare` */
export function releaseCompareRange({ beforeSha, headSha, repo, ghToken }) {
  const head = String(headSha ?? "").trim();
  if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error("invalid headSha");
  const before = String(beforeSha ?? "").trim();
  if (before && before !== ZERO && /^[0-9a-f]{40}$/i.test(before)) {
    return `${before}...${head}`;
  }
  const env = ghToken ? { ...process.env, GH_TOKEN: ghToken } : process.env;
  let tags = [];
  try {
    const out = execFileSync(
      "gh",
      ["release", "list", "--repo", repo, "--limit", "30", "--json", "tagName"],
      { encoding: "utf8", env },
    );
    tags = JSON.parse(out).map((r) => r.tagName).filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  } catch {
    return `${head}~20...${head}`;
  }
  for (const tag of tags) {
    try {
      const sha = execFileSync("git", ["rev-list", "-n", "1", tag], { encoding: "utf8" }).trim();
      if (sha && sha !== head) return `${sha}...${head}`;
    } catch {
      /* try next tag */
    }
  }
  return `${head}~20...${head}`;
}

function cli() {
  const args = process.argv.slice(2);
  const get = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const range = releaseCompareRange({
    beforeSha: get("--before"),
    headSha: get("--head"),
    repo: get("--repo"),
    ghToken: process.env.GH_TOKEN,
  });
  process.stdout.write(`${range}\n`);
}

if (isCliEntry(import.meta.url)) {
  try {
    cli();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
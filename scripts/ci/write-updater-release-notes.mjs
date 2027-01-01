#!/usr/bin/env node
/**
 * Release notes text for latest.json (same commit range as the GitHub release body).
 */
import { buildReleaseBody } from "./publish-main-github-release.mjs";
import { releaseCompareRange } from "./release-compare-range.mjs";
import { isCliEntry } from "./is-cli.mjs";

function cli() {
  const args = process.argv.slice(2);
  const get = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const repo = get("--repo") ?? process.env.GITHUB_REPOSITORY;
  const version = get("--version");
  const beforeSha = get("--before");
  const headSha = get("--head");
  const shortSha = get("--short-sha") ?? (headSha ? headSha.slice(0, 7) : "");
  const ghToken = process.env.GH_TOKEN;
  if (!repo || !version || !headSha || !ghToken) {
    throw new Error("need --repo --version --head and GH_TOKEN");
  }
  const compareRange = releaseCompareRange({ beforeSha, headSha, repo, ghToken });
  const body = buildReleaseBody({
    version,
    shortSha,
    dmgName: `Octo-${version}-macos-aarch64.dmg`,
    signNote: "see GitHub release",
    updaterConfigured: true,
    repository: repo,
    compareRange,
    ghToken,
  });
  process.stdout.write(body);
}

if (isCliEntry(import.meta.url)) {
  try {
    cli();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
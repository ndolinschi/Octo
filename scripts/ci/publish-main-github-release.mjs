#!/usr/bin/env node
/**
 * Create/publish the main-branch macOS GitHub release (draft → upload → publish).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNewestReleaseVersion } from "./desktop-release-version.mjs";
import { releaseCompareRange } from "./release-compare-range.mjs";
import { isCliEntry } from "./is-cli.mjs";

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

export function shouldMarkLatest({ version, repo, ghToken }) {
  const env = { ...process.env, GH_TOKEN: ghToken };
  let rows = [];
  try {
    rows = JSON.parse(
      run("gh", ["release", "list", "--repo", repo, "--limit", "50", "--json", "tagName"], { env }).trim(),
    );
  } catch {
    return true;
  }
  return isNewestReleaseVersion(
    version,
    rows.map((r) => r.tagName),
  );
}

export function buildReleaseBody({
  version,
  shortSha,
  dmgName,
  signNote,
  updaterConfigured,
  repository,
  compareRange,
  ghToken,
}) {
  const env = { ...process.env, GH_TOKEN: ghToken };
  const lines = [
    `macOS **Apple Silicon (aarch64)** desktop build from \`main\` @ \`${shortSha}\`.`,
    "",
    `- **Signing:** ${signNote}.`,
    `- **Install:** open \`${dmgName}\` and drag Octo to Applications. If Gatekeeper blocks the first launch, right-click → Open or run \`xattr -dr com.apple.quarantine /Applications/Octo.app\`.`,
  ];
  if (updaterConfigured) {
    lines.push(
      `- **In-app updates:** \`latest.json\` is attached; stable URL: \`https://github.com/${repository}/releases/latest/download/latest.json\`.`,
    );
  } else {
    lines.push(
      "- **In-app updates:** **not configured** (set `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and repo variable `TAURI_UPDATER_PUBKEY`). Download the .dmg from this release until then.",
    );
  }
  lines.push(`- **Checksum:** verify with \`sha256sum -c ${dmgName}.sha256\`.`, "");
  try {
    const commits = run(
      "gh",
      [
        "api",
        `repos/${repository}/compare/${compareRange}`,
        "--jq",
        '.commits[] | "- " + (.commit.message | split("\n")[0])',
      ],
      { env },
    )
      .trim()
      .split("\n")
      .filter(Boolean);
    lines.push(...commits);
  } catch {
    /* optional log */
  }
  return `${lines.join("\n")}\n`;
}

function cli() {
  const args = process.argv.slice(2);
  const get = (f) => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const repo = get("--repo") ?? process.env.GITHUB_REPOSITORY;
  const tag = get("--tag");
  const version = get("--version");
  const targetSha = get("--target");
  const assetsDir = get("--assets-dir") ?? "release-assets";
  const beforeSha = get("--before-sha");
  const headSha = get("--head-sha") ?? targetSha;
  const shortSha = get("--short-sha") ?? (headSha ? headSha.slice(0, 7) : "");
  const updater = get("--updater") === "true";
  const appleSigning = get("--apple-signing") === "true";
  const ghToken = process.env.GH_TOKEN;
  if (!repo || !tag || !version || !targetSha || !ghToken) {
    throw new Error("need --repo --tag --version --target and GH_TOKEN");
  }
  const env = { ...process.env, GH_TOKEN: ghToken };
  const dmg = `Octo-${version}-macos-aarch64.dmg`;
  const signNote = appleSigning
    ? "signed with the repository Apple Developer ID (notarization when Apple secrets are set)"
    : "ad-hoc signed only (no Apple Developer ID / notarization)";
  const compareRange = releaseCompareRange({ beforeSha, headSha, repo, ghToken });
  const body = buildReleaseBody({
    version,
    shortSha,
    dmgName: dmg,
    signNote,
    updaterConfigured: updater,
    repository: repo,
    compareRange,
    ghToken,
  });
  const bodyFile = join(mkdtempSync(join(tmpdir(), "octo-release-")), "notes.md");
  writeFileSync(bodyFile, body);
  const assets = [dmg, `${dmg}.sha256`];
  if (existsSync(join(assetsDir, "latest.json"))) {
    assets.push("latest.json", `Octo-${version}-macos-aarch64.app.tar.gz`, `Octo-${version}-macos-aarch64.app.tar.gz.sig`);
  }
  const assetPaths = assets.map((a) => join(assetsDir, a));
  for (const p of assetPaths) {
    readFileSync(p);
  }
  run(
    "gh",
    [
      "release",
      "create",
      tag,
      "--repo",
      repo,
      "--target",
      targetSha,
      "--draft",
      "--title",
      `Octo ${version} (main ${shortSha})`,
      "--notes-file",
      bodyFile,
    ],
    { env, stdio: "inherit" },
  );
  run("gh", ["release", "upload", tag, "--repo", repo, ...assetPaths], { env, stdio: "inherit" });
  const markLatest = shouldMarkLatest({ version, repo, ghToken });
  const editArgs = ["release", "edit", tag, "--repo", repo, "--draft=false"];
  editArgs.push(markLatest ? "--latest=true" : "--latest=false");
  run("gh", editArgs, { env, stdio: "inherit" });
}

if (isCliEntry(import.meta.url)) {
  try {
    cli();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
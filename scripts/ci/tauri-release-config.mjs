#!/usr/bin/env node
/**
 * JSON config fragment for `tauri build --config` on release builds.
 */
import { isCliEntry } from "./is-cli.mjs";

export function assertUpdaterSigningPair({ signingPrivateKey, pubkey }) {
  const hasKey = Boolean(signingPrivateKey && String(signingPrivateKey).trim());
  const hasPub = Boolean(pubkey && String(pubkey).trim());
  if (hasKey !== hasPub) {
    throw new Error(
      "updater signing requires both TAURI_SIGNING_PRIVATE_KEY and TAURI_UPDATER_PUBKEY (set both or neither)",
    );
  }
  return hasKey && hasPub;
}

export function tauriReleaseConfig({ version, pubkey, signingEnabled, endpoints }) {
  const updaterOn = Boolean(signingEnabled && pubkey && pubkey.trim());
  const config = {
    version,
    bundle: {
      createUpdaterArtifacts: updaterOn,
    },
    build: {
      beforeBuildCommand: "pnpm build",
    },
  };
  if (updaterOn) {
    config.plugins = {
      updater: {
        endpoints: endpoints ?? ["https://github.com/ndolinschi/Octo/releases/latest/download/latest.json"],
        pubkey: pubkey.trim(),
      },
    };
  }
  return config;
}

function cli() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const version = get("--version");
  if (!version) throw new Error("need --version");
  const pubkey = process.env.TAURI_UPDATER_PUBKEY ?? get("--pubkey") ?? "";
  const signingPrivateKey = process.env.TAURI_SIGNING_PRIVATE_KEY ?? "";
  if (args.includes("--require-pair")) {
    assertUpdaterSigningPair({ signingPrivateKey, pubkey });
  }
  const signingEnabled = signingPrivateKey ? true : args.includes("--signing");
  const json = tauriReleaseConfig({ version, pubkey, signingEnabled });
  process.stdout.write(`${JSON.stringify(json)}\n`);
}

if (isCliEntry(import.meta.url)) {
  try {
    cli();
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
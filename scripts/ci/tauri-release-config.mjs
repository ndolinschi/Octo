#!/usr/bin/env node
/**
 * JSON config fragment for `tauri build --config` on release builds.
 */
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
  const signingEnabled = process.env.TAURI_SIGNING_PRIVATE_KEY ? true : args.includes("--signing");
  const json = tauriReleaseConfig({ version, pubkey, signingEnabled });
  process.stdout.write(`${JSON.stringify(json)}\n`);
}

if (process.argv[1]?.endsWith("tauri-release-config.mjs")) {
  cli();
}
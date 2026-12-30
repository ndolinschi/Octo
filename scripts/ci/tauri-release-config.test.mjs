import assert from "node:assert/strict";
import test from "node:test";
import { tauriReleaseConfig } from "./tauri-release-config.mjs";

test("tauriReleaseConfig enables updater only with signing and pubkey", () => {
  const off = tauriReleaseConfig({ version: "0.2.3", pubkey: "", signingEnabled: false });
  assert.equal(off.bundle.createUpdaterArtifacts, false);
  assert.equal(off.plugins, undefined);

  const on = tauriReleaseConfig({ version: "0.2.3", pubkey: "dW50cnVzdGVkIGNvbnRlbnQ=", signingEnabled: true });
  assert.equal(on.bundle.createUpdaterArtifacts, true);
  assert.ok(on.plugins?.updater?.pubkey);
});
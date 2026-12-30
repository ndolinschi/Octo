import assert from "node:assert/strict";
import test from "node:test";
import { assertUpdaterSigningPair, tauriReleaseConfig } from "./tauri-release-config.mjs";

test("tauriReleaseConfig enables updater only with signing and pubkey", () => {
  const off = tauriReleaseConfig({ version: "0.2.3", pubkey: "", signingEnabled: false });
  assert.equal(off.bundle.createUpdaterArtifacts, false);
  assert.equal(off.plugins, undefined);

  const on = tauriReleaseConfig({ version: "0.2.3", pubkey: "dW50cnVzdGVkIGNvbnRlbnQ=", signingEnabled: true });
  assert.equal(on.bundle.createUpdaterArtifacts, true);
  assert.ok(on.plugins?.updater?.pubkey);
});

test("assertUpdaterSigningPair rejects a single configured secret", () => {
  assert.throws(() => assertUpdaterSigningPair({ signingPrivateKey: "k", pubkey: "" }));
  assert.throws(() => assertUpdaterSigningPair({ signingPrivateKey: "", pubkey: "p" }));
  assert.equal(assertUpdaterSigningPair({ signingPrivateKey: "k", pubkey: "p" }), true);
});
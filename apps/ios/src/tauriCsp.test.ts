import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const conf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8")) as {
  identifier: string;
  app: { security: { csp: unknown; dangerousDisableAssetCspModification?: unknown } };
  bundle: { iOS?: { minimumSystemVersion?: string } };
};

const plist = readFileSync(new URL("../src-tauri/Info.ios.plist", import.meta.url), "utf8");

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .filter((parts) => parts[0])
      .map(([name, ...values]) => [name ?? "", values]),
  );
}

test("iOS Tauri app has strict CSP (no remote connect-src; traffic routes through Rust proxy)", () => {
  const csp = conf.app.security.csp;
  assert.equal(typeof csp, "string");
  const d = directives(csp as string);
  assert.deepEqual(d.get("default-src"), ["'self'"]);
  assert.deepEqual(d.get("script-src"), ["'self'", "blob:"]);
  assert.deepEqual(d.get("frame-src"), ["'none'"]);
  assert.deepEqual(d.get("object-src"), ["'none'"]);
  for (const v of d.get("connect-src") ?? []) {
    assert.equal(/^('self'|ipc:|http:\/\/ipc\.localhost|https:\/\/ipc\.localhost|tauri:)$/.test(v), true, v);
  }
  for (const name of ["default-src", "script-src", "connect-src", "img-src", "frame-src", "worker-src"]) {
    assert.equal((d.get(name) ?? []).includes("*"), false, `${name} allows wildcard`);
    assert.equal((d.get(name) ?? []).includes("'unsafe-eval'"), false, `${name} allows eval`);
  }
  assert.deepEqual(conf.app.security.dangerousDisableAssetCspModification, ["style-src"]);
});

test("iOS bundle targets iOS 16+ and Info.ios.plist enables Split View, Bonjour, camera, and local networking", () => {
  assert.equal(conf.identifier, "com.ndolinschi.octo.ios");
  assert.equal(conf.bundle.iOS?.minimumSystemVersion, "16.0");
  assert.match(plist, /<key>UIRequiresFullScreen<\/key>\s*<false\/>/);
  assert.match(plist, /_octo\._tcp/);
  assert.match(plist, /<key>NSCameraUsageDescription<\/key>/);
  assert.match(plist, /<key>NSPhotoLibraryUsageDescription<\/key>/);
  assert.match(plist, /<key>NSLocalNetworkUsageDescription<\/key>/);
  assert.match(plist, /<key>NSAllowsLocalNetworking<\/key>\s*<true\/>/);
  assert.match(plist, /<string>octo<\/string>/);
});

test("octo-ios-native Tauri 2 Swift plugin crate is configured for auto-linking", () => {
  const cargo = readFileSync(new URL("../src-tauri/octo-ios-native/Cargo.toml", import.meta.url), "utf8");
  const buildRs = readFileSync(new URL("../src-tauri/octo-ios-native/build.rs", import.meta.url), "utf8");
  const pkgSwift = readFileSync(new URL("../src-tauri/octo-ios-native/ios/Package.swift", import.meta.url), "utf8");
  const swiftSrc = readFileSync(new URL("../src-tauri/octo-ios-native/ios/Sources/OctoIosPlugin.swift", import.meta.url), "utf8");

  assert.match(cargo, /name\s*=\s*"octo-ios-native"/);
  assert.match(cargo, /links\s*=\s*"octo-ios-native"/);
  assert.match(buildRs, /ios_path\("ios"\)/);
  assert.match(pkgSwift, /name:\s*"octo-ios-native"/);
  assert.match(pkgSwift, /targets:\s*\["octo-ios-native"\]/);
  assert.match(pkgSwift, /\.\.\/\.tauri\/tauri-api/);
  assert.match(swiftSrc, /@_cdecl\("init_plugin_octo_ios"\)/);
});

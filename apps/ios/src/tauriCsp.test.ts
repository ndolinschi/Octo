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

test("Tauri npm packages and Cargo.lock crates share matching major.minor versions", () => {
  const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lockText = readFileSync(new URL("../src-tauri/Cargo.lock", import.meta.url), "utf8");
  const cargoVersions = new Map<string, string>();
  for (const match of lockText.matchAll(/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g)) {
    const [, name, version] = match;
    if (name && version) cargoVersions.set(name, version);
  }

  const majorMinor = (ver: string) => {
    const [maj, min] = ver.split(".");
    assert.ok(maj && min, `Invalid semver: ${ver}`);
    return `${maj}.${min}`;
  };

  const npmDeps = { ...pkgJson.dependencies, ...pkgJson.devDependencies };
  const checked: string[] = [];
  for (const pkgName of Object.keys(npmDeps)) {
    if (!pkgName.startsWith("@tauri-apps/") || pkgName === "@tauri-apps/cli") continue;
    const suffix = pkgName.slice("@tauri-apps/".length);
    const crateName = suffix === "api" ? "tauri" : `tauri-${suffix}`;
    const npmPkg = JSON.parse(readFileSync(new URL(`../node_modules/${pkgName}/package.json`, import.meta.url), "utf8")) as {
      version: string;
    };
    const cargoVer = cargoVersions.get(crateName) ?? "";
    assert.ok(cargoVer, `Missing crate ${crateName} in apps/ios/src-tauri/Cargo.lock`);
    assert.equal(majorMinor(npmPkg.version), majorMinor(cargoVer), `${pkgName}@${npmPkg.version} must match ${crateName}@${cargoVer} minor version`);
    checked.push(`${pkgName}@${npmPkg.version} == ${crateName}@${cargoVer}`);
  }
  assert.ok(checked.length >= 6, `Expected >=6 Tauri pairs, checked: ${checked.length}`);
});

test("iOS native plugin avoids blocking main-thread run_mobile_plugin calls", () => {
  const nativeRust = readFileSync(new URL("../src-tauri/octo-ios-native/src/lib.rs", import.meta.url), "utf8");
  const appRust = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

  assert.match(nativeRust, /run_mobile_plugin_async/);
  assert.equal(/run_mobile_plugin\s*[:< (]/.test(nativeRust), false, "Blocking run_mobile_plugin can deadlock the iOS main thread");
  assert.match(appRust, /async fn octo_start_discovery\(/);
  assert.match(appRust, /async fn octo_take_pending_deep_link\(/);
});

test("apps/ios/index.html declares data-ios on root html element for boot safe-area insets", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<html\b[^>]*\bdata-ios\b/);
});

test("OctoIosPlugin guards stale Bonjour callbacks and triggers events on main thread", () => {
  const swiftSrc = readFileSync(new URL("../src-tauri/octo-ios-native/ios/Sources/OctoIosPlugin.swift", import.meta.url), "utf8");
  assert.match(swiftSrc, /self\.browser === browser/);
  assert.match(swiftSrc, /self\.resolvers\[name\] === conn/);
  assert.match(swiftSrc, /oldBrowser\?\.stateUpdateHandler = nil/);
  assert.match(swiftSrc, /DispatchQueue\.main\.async[\s\S]*?self\?\.trigger\("octo-lan-hosts"/);
});

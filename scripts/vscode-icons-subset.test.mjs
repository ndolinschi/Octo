import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { CURATED_FILES, CURATED_FOLDERS, iconKey, iconSubset, MAX_ICON_BODY_BYTES, reachableIconNames, vscodeIconsSubset } from "./vscode-icons-subset.mjs";

const require = createRequire(new URL("../packages/ui/package.json", import.meta.url));
const full = require("@iconify-json/vscode-icons/icons.json");
const lib = require("vscode-icons-js");

test("the curated subset keeps modern dev icons, enforces <5 KiB per icon and <300 KiB total", () => {
  const subset = iconSubset();
  const keys = Object.keys(subset.icons);
  assert.ok(keys.length >= 100 && keys.length <= 220, `expected ~150 curated icons, got ${keys.length}`);

  // Every curated icon under the size cap matches the full Iconify definition verbatim.
  for (const name of reachableIconNames()) {
    const key = iconKey(name);
    const entry = full.icons[key];
    if (!entry) continue;
    const bytes = Buffer.byteLength(entry.body, "utf8");
    if (bytes < MAX_ICON_BODY_BYTES) {
      assert.equal(subset.icons[key], entry, `${name}`);
    } else {
      assert.equal(subset.icons[key], undefined, `oversized icon ${key} (${bytes} B) should be excluded`);
    }
  }

  // Defaults are always present for clean fallbacks.
  for (const key of ["default-file", "default-folder", "default-folder-opened"]) {
    assert.ok(subset.icons[key], key);
  }

  // Common dev files & folders resolve to kept icons (unless above the 5 KiB outlier cap).
  for (const name of ["main.go", "App.tsx", "package.json", "Dockerfile", "README.md", "Cargo.toml", "style.css", "x.unknown-ext"]) {
    const key = iconKey(lib.getIconForFile(name));
    assert.ok(subset.icons[key] || !full.icons[key], name);
  }
  for (const name of ["src", "node_modules", ".github", "components", "anything"]) {
    for (const svg of [lib.getIconForFolder(name), lib.getIconForOpenFolder(name)]) {
      const key = iconKey(svg);
      assert.ok(subset.icons[key] || !full.icons[key], svg);
    }
  }
  assert.ok(CURATED_FILES.length > 50 && CURATED_FOLDERS.length > 30);

  // Per-icon and total serialized size ceilings.
  for (const [key, entry] of Object.entries(subset.icons)) {
    const bytes = Buffer.byteLength(entry.body, "utf8");
    assert.ok(bytes < MAX_ICON_BODY_BYTES, `${key} body is ${bytes} B (>= ${MAX_ICON_BODY_BYTES} B)`);
  }
  const totalBytes = Buffer.byteLength(JSON.stringify(subset), "utf8");
  assert.ok(totalBytes < 300 * 1024, `subset JSON is ${(totalBytes / 1024).toFixed(1)} KiB (>= 300 KiB)`);
  assert.equal(subset.width, full.width);
});

test("the plugin serves the icon set import and nothing else", () => {
  const plugin = vscodeIconsSubset();
  const id = plugin.resolveId("@iconify-json/vscode-icons/icons.json");
  assert.ok(id);
  assert.equal(plugin.resolveId("react"), null);
  const code = plugin.load(id);
  assert.match(code, /^export default \{/);
  assert.equal(plugin.load("other"), null);
});

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { iconKey, iconSubset, reachableIconNames, vscodeIconsSubset } from "./vscode-icons-subset.mjs";

const require = createRequire(new URL("../packages/ui/package.json", import.meta.url));
const full = require("@iconify-json/vscode-icons/icons.json");
const lib = require("vscode-icons-js");

test("the subset keeps every icon vscode-icons-js can name and drops the rest", () => {
  const subset = iconSubset();
  for (const name of reachableIconNames()) {
    const key = iconKey(name);
    assert.equal(subset.icons[key], full.icons[key], `${name}`);
  }
  for (const name of ["main.go", "package.json", "Dockerfile", "README.md", "x.unknown-ext"]) {
    const key = iconKey(lib.getIconForFile(name));
    assert.ok(subset.icons[key] || !full.icons[key], name);
  }
  for (const name of ["src", "node_modules", ".github", "anything"]) {
    for (const svg of [lib.getIconForFolder(name), lib.getIconForOpenFolder(name)]) {
      assert.ok(subset.icons[iconKey(svg)] || !full.icons[iconKey(svg)], svg);
    }
  }
  for (const key of ["default-file", "default-folder", "default-folder-opened"]) assert.ok(subset.icons[key], key);
  assert.equal(subset.width, full.width);
  assert.ok(Object.keys(subset.icons).length < Object.keys(full.icons).length / 2 + 100);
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

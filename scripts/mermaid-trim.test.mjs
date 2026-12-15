import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { mermaidTrim, trimMermaidLayoutChunk } from "./mermaid-trim.mjs";

const require = createRequire(new URL("../packages/ui/package.json", import.meta.url));
const mermaidPkgDir = path.dirname(require.resolve("mermaid/package.json"));
const chunksDir = path.join(mermaidPkgDir, "dist/chunks/mermaid.core");

function findLayoutChunk() {
  for (const name of readdirSync(chunksDir)) {
    if (!/^chunk-.*\.mjs$/.test(name)) continue;
    const full = path.join(chunksDir, name);
    const code = readFileSync(full, "utf8");
    if (code.includes("registerDefaultLayoutLoaders") && code.includes("elkLayoutLoaders")) {
      return { full, code };
    }
  }
  return null;
}

test("mermaidTrim strips elk and cose-bilkent from the installed Mermaid layout chunk and preserves dagre fallback", () => {
  const found = findLayoutChunk();
  assert.ok(found, `expected Mermaid layout chunk in ${chunksDir}`);

  const plugin = mermaidTrim();
  const res = plugin.transform(found.code, found.full);
  assert.ok(res && typeof res.code === "string", "plugin should transform Mermaid layout chunk");
  assert.doesNotMatch(res.code, /elk-[A-Z0-9]+\.mjs/, "elk dynamic import should be removed");
  assert.doesNotMatch(res.code, /cose-bilkent-[A-Z0-9]+\.mjs/, "cose-bilkent dynamic import should be removed");
  assert.match(res.code, /name:\s*"dagre"/, "dagre layout loader must stay registered");
  assert.match(res.code, /LAST_RESORT_LAYOUT\s*=\s*"dagre"/, "dagre fallback must remain intact");
  assert.match(res.code, /getRegisteredLayoutAlgorithm/, "fallback resolver must remain exported");

  // Simulate `registerDefaultLayoutLoaders` + `getRegisteredLayoutAlgorithm` behavior on trimmed source:
  // `elk` and `elk.layered` are unregistered, so fallback resolves cleanly to `"dagre"`.
  const layoutAlgorithms = Object.create(null);
  const registered = [...res.code.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]);
  for (const name of registered) layoutAlgorithms[name] = true;
  assert.equal(Object.hasOwn(layoutAlgorithms, "elk"), false);
  assert.equal(Object.hasOwn(layoutAlgorithms, "cose-bilkent"), false);
  assert.equal(Object.hasOwn(layoutAlgorithms, "dagre"), true);
  assert.equal(Object.hasOwn(layoutAlgorithms, "layered"), true);

  // Unrelated modules pass through untouched.
  assert.equal(plugin.transform("export const x = 1;", "/some/other/file.mjs"), null);
});

test("trimMermaidLayoutChunk fails loudly if Mermaid chunk format changes", () => {
  assert.throws(() => trimMermaidLayoutChunk("function registerDefaultLayoutLoaders() {}"), /elkLayoutLoaders/);
  assert.throws(
    () => trimMermaidLayoutChunk('var elkLayoutLoaders = /* @__PURE__ */ __name(() => [], "elkLayoutLoaders");'),
    /cose-bilkent/,
  );
});

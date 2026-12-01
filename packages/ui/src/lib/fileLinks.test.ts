import assert from "node:assert/strict";
import test from "node:test";
import { fileLookup, looksLikePath, parseFileRefToken, resolveFileRef } from "./fileLinks";
import { locateInProject } from "./toolsMore";

const files = [
  { folder: "atlas-api", path: "src/auth/refresh.ts" },
  { folder: "atlas-web", path: "src/lib/session.ts" },
  { folder: "atlas-api", path: "README.md" },
  { folder: "atlas-web", path: "README.md" },
];
const lookup = fileLookup(files);

test("folder/path and paths unique under one folder resolve", () => {
  assert.deepEqual(resolveFileRef("atlas-api/src/auth/refresh.ts", lookup), { folder: "atlas-api", path: "src/auth/refresh.ts" });
  assert.deepEqual(resolveFileRef("src/lib/session.ts", lookup), { folder: "atlas-web", path: "src/lib/session.ts" });
});

test("line and range suffixes", () => {
  assert.deepEqual(resolveFileRef("src/auth/refresh.ts:12", lookup), { folder: "atlas-api", path: "src/auth/refresh.ts", start: 12 });
  assert.deepEqual(resolveFileRef("atlas-api/src/auth/refresh.ts:12-20", lookup), { folder: "atlas-api", path: "src/auth/refresh.ts", start: 12, end: 20 });
});

test("ambiguous or unknown code stays plain", () => {
  assert.equal(resolveFileRef("README.md", lookup), null);
  assert.equal(resolveFileRef("src/nope.ts", lookup), null);
  assert.equal(resolveFileRef("refresh_reused", lookup), null);
});

test("path-like detection", () => {
  assert.ok(looksLikePath("src/a.ts:3"));
  assert.ok(looksLikePath("README.md"));
  assert.ok(looksLikePath("C:\\code\\atlas-api\\src\\auth\\refresh.ts:12"));
  assert.ok(!looksLikePath("401"));
  assert.ok(!looksLikePath("BroadcastChannel"));
  assert.ok(!looksLikePath("https://x.dev/a"));
});

test("parseFileRefToken extracts POSIX/Windows paths and valid 1-based line ranges", () => {
  assert.deepEqual(parseFileRefToken("  src/a.ts:12-20 "), { path: "src/a.ts", start: 12, end: 20 });
  assert.deepEqual(parseFileRefToken("/repo/src/a.ts:5"), { path: "/repo/src/a.ts", start: 5 });
  assert.deepEqual(parseFileRefToken("C:\\repo\\src\\a.ts:10-15"), { path: "C:\\repo\\src\\a.ts", start: 10, end: 15 });
  assert.deepEqual(parseFileRefToken("src/a.ts:20-10"), { path: "src/a.ts", start: 20 });
  assert.deepEqual(parseFileRefToken("src/a.ts:0"), { path: "src/a.ts" });
  assert.equal(parseFileRefToken("https://example.com/a.ts"), null);
  assert.equal(parseFileRefToken("foo bar"), null);
});

test("resolveFileRef resolves absolute POSIX and Windows paths via locate when present in lookup", () => {
  const roots = [
    { label: "atlas-api", path: "/Users/maya/.octo/worktrees/wrk_1/atlas-api" },
    { label: "atlas-web", path: "C:\\work\\atlas-web" },
  ];
  const locate = (raw: string) => locateInProject(roots, raw);
  assert.deepEqual(resolveFileRef("/Users/maya/.octo/worktrees/wrk_1/atlas-api/src/auth/refresh.ts:12-20", lookup, locate), {
    folder: "atlas-api",
    path: "src/auth/refresh.ts",
    start: 12,
    end: 20,
  });
  assert.deepEqual(resolveFileRef("C:\\work\\atlas-web\\src\\lib\\session.ts:8", lookup, locate), {
    folder: "atlas-web",
    path: "src/lib/session.ts",
    start: 8,
  });
  assert.equal(resolveFileRef("/Users/maya/.octo/worktrees/wrk_1/atlas-api/src/missing.ts", lookup, locate), null);
  assert.equal(resolveFileRef("/etc/hosts", lookup, locate), null);
});

test("the lookup is shared per list", () => {
  assert.equal(fileLookup(files), lookup);
});

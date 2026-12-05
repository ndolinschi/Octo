import assert from "node:assert/strict";
import test from "node:test";
import { vscodeFileIcon, vscodeFolderIcon } from "./vscodeIcons";

test("vscodeFileIcon returns cached deterministic SVG data URLs across repeated and mixed-case lookups", () => {
  const ts1 = vscodeFileIcon("src/app/AppShell.tsx");
  const ts2 = vscodeFileIcon("other/AppShell.tsx");
  assert.ok(ts1.startsWith("data:image/svg+xml;utf8,"));
  assert.equal(ts1, ts2);

  const readme1 = vscodeFileIcon("README.md");
  const readme2 = vscodeFileIcon("docs/readme.MD");
  assert.ok(readme1.startsWith("data:image/svg+xml;utf8,"));
  assert.equal(vscodeFileIcon("README.md"), readme1);
  assert.ok(readme2.startsWith("data:image/svg+xml;utf8,"));
});

test("vscodeFolderIcon caches open and closed folder icons separately including compact folder chains", () => {
  const closed = vscodeFolderIcon("src/components", false);
  const open = vscodeFolderIcon("src/components", true);
  assert.ok(closed.startsWith("data:image/svg+xml;utf8,"));
  assert.ok(open.startsWith("data:image/svg+xml;utf8,"));
  assert.notEqual(closed, open);
  assert.equal(vscodeFolderIcon("src/components", false), closed);
  assert.equal(vscodeFolderIcon("src/components", true), open);
});

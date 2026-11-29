import assert from "node:assert/strict";
import test from "node:test";
import { fileKey } from "../../lib/files";
import { CHAT, fileTab, toolTab, type Group } from "./layout";
import { initPanelHost, reconcilePanelHost } from "./panelHost";

const group = (id: string, tabs: Group["tabs"], active: Group["active"], size = 1): Group => ({ id, tabs, active, size });

test("same-group tab reorder keeps panel entries order and reference identical (no iframe DOM move)", () => {
  const browser = toolTab("browser");
  const term = toolTab("terminal");
  let host = initPanelHost([group("g1", [CHAT, browser, term], browser)]);
  host = reconcilePanelHost(host, [group("g1", [CHAT, browser, term], term)]);
  assert.deepEqual(
    host.entries.map((e) => e.key),
    [browser, term],
  );
  // Reorder tabs in strip: [CHAT, term, browser]
  const after = reconcilePanelHost(host, [group("g1", [CHAT, term, browser], browser)]);
  assert.equal(after, host);
});

test("moving and splitting Browser / Terminal across groups keeps keys and array order stable", () => {
  const browser = toolTab("browser");
  const term = toolTab("terminal");
  let host = initPanelHost([group("g1", [CHAT, browser, term], CHAT)]);
  host = reconcilePanelHost(host, [group("g1", [CHAT, browser, term], browser)]);
  host = reconcilePanelHost(host, [group("g1", [CHAT, browser, term], term)]);
  const keysBefore = host.entries.map((e) => e.key);

  // Split browser into new right group g2
  host = reconcilePanelHost(host, [group("g1", [CHAT, term], term, 0.5), group("g2", [browser], browser, 0.5)]);
  assert.deepEqual(
    host.entries.map((e) => e.key),
    keysBefore,
  );
  assert.equal(host.entries.find((e) => e.tab === browser)?.groupId, "g2");

  // Move terminal into g2 as well
  host = reconcilePanelHost(host, [group("g1", [CHAT], CHAT, 0.5), group("g2", [browser, term], term, 0.5)]);
  assert.deepEqual(
    host.entries.map((e) => e.key),
    keysBefore,
  );
  assert.equal(host.entries.find((e) => e.tab === term)?.groupId, "g2");
});

test("file shell key moves with a split file tab when the source group has no file tabs left", () => {
  const f1 = fileTab(fileKey("f1", "src/a.ts"));
  let host = initPanelHost([group("g1", [CHAT, f1], f1)]);
  const shellKey = host.entries.find((e) => e.isFileShell)?.key;
  assert.ok(shellKey);

  // Split f1 into new group g2 -> g1 has no file tabs left, so g2 reuses the exact same shell key
  host = reconcilePanelHost(host, [group("g1", [CHAT], CHAT, 0.5), group("g2", [f1], f1, 0.5)]);
  const moved = host.entries.find((e) => e.isFileShell);
  assert.equal(moved?.key, shellKey);
  assert.equal(moved?.groupId, "g2");
  assert.equal(moved?.tab, f1);
});

test("splitting one of two file tabs keeps source shell intact and appends a second shell", () => {
  const f1 = fileTab(fileKey("f1", "src/a.ts"));
  const f2 = fileTab(fileKey("f1", "src/b.ts"));
  let host = initPanelHost([group("g1", [CHAT, f1, f2], f1)]);
  const shell1 = host.entries.find((e) => e.isFileShell)?.key;
  assert.ok(shell1);

  host = reconcilePanelHost(host, [group("g1", [CHAT, f1], f1, 0.5), group("g2", [f2], f2, 0.5)]);
  const shells = host.entries.filter((e) => e.isFileShell);
  assert.equal(shells.length, 2);
  assert.equal(shells[0]?.key, shell1);
  assert.equal(shells[0]?.groupId, "g1");
  assert.equal(shells[1]?.groupId, "g2");
  assert.equal(shells[1]?.tab, f2);
});

test("closing a tab removes only that entry without shifting other keys", () => {
  const browser = toolTab("browser");
  const term = toolTab("terminal");
  let host = initPanelHost([group("g1", [CHAT, term, browser], CHAT)]);
  host = reconcilePanelHost(host, [group("g1", [CHAT, term, browser], term)]);
  host = reconcilePanelHost(host, [group("g1", [CHAT, term, browser], browser)]);
  host = reconcilePanelHost(host, [group("g1", [CHAT, browser], browser)]);
  assert.deepEqual(
    host.entries.map((e) => e.key),
    [CHAT, browser],
  );
  assert.equal(host.visited.has(term), false);
});

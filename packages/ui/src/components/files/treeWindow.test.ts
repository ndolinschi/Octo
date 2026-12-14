import assert from "node:assert/strict";
import test from "node:test";
import { computeTreeWindow, FILE_TREE_OVERSCAN, FILE_TREE_ROOT_GAP_PX, FILE_TREE_VIRTUAL_THRESHOLD, treeRowTop } from "./treeWindow";

test("computeTreeWindow keeps small trees unvirtualized", () => {
  const win = computeTreeWindow({
    count: FILE_TREE_VIRTUAL_THRESHOLD,
    rowHeight: 24,
    rootGapIndexes: [],
    scrollTop: 0,
    viewportHeight: 400,
  });
  assert.deepEqual(win, {
    virtual: false,
    start: 0,
    end: FILE_TREE_VIRTUAL_THRESHOLD,
    topPad: 0,
    bottomPad: 0,
    totalHeight: FILE_TREE_VIRTUAL_THRESHOLD * 24,
  });
});

test("computeTreeWindow windows 5000 rows with overscan and root folder gaps", () => {
  const gaps = [2500];
  const win = computeTreeWindow({
    count: 5000,
    rowHeight: 24,
    rootGapIndexes: gaps,
    scrollTop: treeRowTop(2505, 24, gaps),
    viewportHeight: 480,
  });
  assert.equal(win.virtual, true);
  assert.equal(win.start, 2505 - FILE_TREE_OVERSCAN);
  assert.equal(win.end, 2505 + 20 + FILE_TREE_OVERSCAN);
  assert.equal(win.topPad, treeRowTop(win.start, 24, gaps));
  assert.equal(win.totalHeight, 5000 * 24 + FILE_TREE_ROOT_GAP_PX);
  assert.equal(win.topPad + (win.end - win.start) * 24 + FILE_TREE_ROOT_GAP_PX + win.bottomPad, win.totalHeight);
});

test("computeTreeWindow handles initial 0 viewportHeight safely without mounting 5000 rows", () => {
  const win = computeTreeWindow({
    count: 5000,
    rowHeight: 24,
    rootGapIndexes: [],
    scrollTop: 0,
    viewportHeight: 0,
  });
  assert.equal(win.virtual, true);
  assert.ok(win.end < 80, `expected bounded initial window, got ${win.end}`);
});

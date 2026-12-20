import assert from "node:assert/strict";
import test from "node:test";
import { BLOCKED_LIST_MAX, matchesBlockedScope, mergeBlockedDeduped, parseBlockedList, parseBlockedToolCall, prependBlockedDeduped } from "./parse";

test("parseBlockedToolCall requires id, tool, reason", () => {
  assert.equal(parseBlockedToolCall(null), null);
  assert.equal(parseBlockedToolCall({ id: "a", tool: "bash" }), null);
  const row = parseBlockedToolCall({ id: "a", tool: "bash", reason: "nope" });
  assert.ok(row);
  assert.equal(row.tool, "bash");
  assert.equal(row.reason, "nope");
});

test("prependBlockedDeduped keeps newest duplicate out", () => {
  const a = { id: "1", timestamp: "t", tool: "x", reason: "r" };
  const b = { id: "2", timestamp: "t", tool: "y", reason: "r" };
  const c = { id: "1", timestamp: "t2", tool: "x", reason: "r2" };
  assert.deepEqual(prependBlockedDeduped([a, b], c), [c, b]);
});

test("mergeBlockedDeduped prefers live SSE over REST for same id", () => {
  const live = [{ id: "1", timestamp: "t1", tool: "live", reason: "r" }];
  const rest = [
    { id: "1", timestamp: "t0", tool: "rest", reason: "r" },
    { id: "2", timestamp: "t", tool: "y", reason: "r" },
  ];
  const merged = mergeBlockedDeduped(live, rest);
  assert.ok(merged[0]);
  assert.equal(merged[0].tool, "live");
  assert.ok(merged[1]);
  assert.equal(merged[1].id, "2");
});

test("matchesBlockedScope mirrors harness list filters for empty ids", () => {
  const row = { id: "1", timestamp: "t", tool: "x", reason: "r", projectId: "p1", sessionId: "s1" };
  assert.equal(matchesBlockedScope(row, { projectId: "p1", sessionId: "s1" }), true);
  assert.equal(matchesBlockedScope(row, { projectId: "p1", sessionId: null }), true);
  assert.equal(matchesBlockedScope({ ...row, projectId: "" }, { projectId: "p1", sessionId: null }), false);
  assert.equal(matchesBlockedScope({ ...row, sessionId: "" }, { projectId: "p1", sessionId: "s1" }), false);
  assert.equal(matchesBlockedScope({ ...row, projectId: "other" }, { projectId: "p1", sessionId: null }), false);
});

test("parseBlockedList drops malformed rows", () => {
  const parsed = parseBlockedList([{ id: "ok", tool: "read", reason: "no" }, { id: "", tool: "x", reason: "r" }, null]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.id, "ok");
});

test("prependBlockedDeduped caps at BLOCKED_LIST_MAX", () => {
  const base = Array.from({ length: BLOCKED_LIST_MAX }, (_, i) => ({
    id: `id-${i}`,
    timestamp: "t",
    tool: "x",
    reason: "r",
  }));
  const next = prependBlockedDeduped(base, { id: "new", timestamp: "t", tool: "n", reason: "r" });
  assert.equal(next.length, BLOCKED_LIST_MAX);
  assert.ok(next[0]);
  assert.equal(next[0].id, "new");
});

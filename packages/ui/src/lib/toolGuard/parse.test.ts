import assert from "node:assert/strict";
import test from "node:test";
import { parseBlockedToolCall, prependBlockedDeduped } from "./parse";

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

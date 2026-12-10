import assert from "node:assert/strict";
import test from "node:test";
import { SESSION_TINT_COUNT, sessionTintIndex, tabSessionId, tabTintIndex, type TabSessionContext } from "./sessionTints";

test("sessionTintIndex is deterministic and always in [0, SESSION_TINT_COUNT - 1]", () => {
  const samples = [
    "",
    "a",
    "ses_1",
    "ses_2",
    "ses_3",
    "ses_4",
    "ses_5",
    "ses_6",
    "ses_7",
    "ses_8",
    "01JABCDEF1234567890XYZ",
    "01JABCDEF1234567890XYA",
    "550e8400-e29b-41d4-a716-446655440000",
    "session-with-unicode-🚀-日本語",
  ];
  const seen = new Set<number>();
  for (const id of samples) {
    const first = sessionTintIndex(id);
    const second = sessionTintIndex(id);
    assert.equal(first, second, `unstable hash for ${id}`);
    assert.ok(Number.isInteger(first), `non-integer index for ${id}`);
    assert.ok(first >= 0 && first < SESSION_TINT_COUNT, `out-of-range index ${first} for ${id}`);
    seen.add(first);
  }
  assert.equal(seen.size, SESSION_TINT_COUNT, "expected consecutive session ids to cover all 8 tint slots");
});

const baseCtx = (over: Partial<TabSessionContext> = {}): TabSessionContext => ({
  chatSessionId: "ses_chat",
  focusedSessionId: "ses_focused",
  planSessionId: (id) => (id === "p1" ? "ses_plan" : null),
  agentSessionId: (id) => (id === "a1" ? "ses_agent" : null),
  terminalSessionId: (ref) => (ref.kind === "terminal" ? (ref.terminalId === "t1" ? "ses_term" : null) : "ses_default_term"),
  instanceSessionId: (ref) => {
    if (ref.kind === "file" && ref.key === "proj\0src/app.ts") return "ses_file";
    if (ref.kind === "browser" && ref.browserId === "b1") return "ses_browser";
    if (ref.kind === "tool") return "ses_default_browser";
    if (ref.kind === "run" && ref.name === "test") return "ses_run";
    return null;
  },
  ...over,
});

test("tabSessionId maps chat, session, plan and agent tabs", () => {
  const ctx = baseCtx();
  assert.equal(tabSessionId(null, ctx), null);
  assert.equal(tabSessionId({ kind: "chat" }, ctx), "ses_chat");
  assert.equal(tabSessionId({ kind: "chat" }, baseCtx({ chatSessionId: null })), null);
  assert.equal(tabSessionId({ kind: "session", sessionId: "ses_other" }, ctx), "ses_other");
  assert.equal(tabSessionId({ kind: "session", sessionId: "" }, ctx), null);
  assert.equal(tabSessionId({ kind: "plan", planId: "p1" }, ctx), "ses_plan");
  assert.equal(tabSessionId({ kind: "plan", planId: "missing" }, ctx), "ses_focused");
  assert.equal(tabSessionId({ kind: "agent", agentId: "a1" }, ctx), "ses_agent");
  assert.equal(tabSessionId({ kind: "agent", agentId: "missing" }, ctx), "ses_focused");
});

test("tabSessionId maps workspace tool tabs (Files, Changes, Plans, Processes, etc.) to focusedSessionId", () => {
  const ctx = baseCtx();
  for (const tool of ["files", "changes", "plans", "details", "processes", "review", "agents", "notes", "usage", "memory", "side"]) {
    assert.equal(tabSessionId({ kind: "tool", tool }, ctx), "ses_focused", `expected tool:${tool} to follow focusedSessionId`);
  }
  assert.equal(tabSessionId({ kind: "tool", tool: "files" }, baseCtx({ focusedSessionId: null })), null);
  assert.equal(tabSessionId({ kind: "tool", tool: "sessions" }, ctx), null, "tool:sessions spans all sessions");
});

test("tabSessionId maps session-pinned terminal and instance tabs, falling back to focusedSessionId", () => {
  const ctx = baseCtx();
  assert.equal(tabSessionId({ kind: "terminal", terminalId: "t1" }, ctx), "ses_term");
  assert.equal(tabSessionId({ kind: "terminal", terminalId: "t2" }, ctx), "ses_focused");
  assert.equal(tabSessionId({ kind: "tool", tool: "terminal" }, ctx), "ses_default_term");
  assert.equal(tabSessionId({ kind: "tool", tool: "terminal" }, baseCtx({ terminalSessionId: undefined })), "ses_focused");
  assert.equal(tabSessionId({ kind: "terminal", terminalId: "t1" }, baseCtx({ terminalSessionId: undefined, focusedSessionId: null })), null);

  assert.equal(tabSessionId({ kind: "file", key: "proj\0src/app.ts" }, ctx), "ses_file");
  assert.equal(tabSessionId({ kind: "file", key: "proj\0other.ts" }, ctx), "ses_focused");
  assert.equal(tabSessionId({ kind: "browser", browserId: "b1" }, ctx), "ses_browser");
  assert.equal(tabSessionId({ kind: "browser", browserId: "b2" }, ctx), "ses_focused");
  assert.equal(tabSessionId({ kind: "tool", tool: "browser" }, ctx), "ses_default_browser");
  assert.equal(tabSessionId({ kind: "tool", tool: "browser" }, baseCtx({ instanceSessionId: undefined })), "ses_focused");
  assert.equal(tabSessionId({ kind: "run", name: "test" }, ctx), "ses_run");
  assert.equal(tabSessionId({ kind: "run", name: "lint" }, ctx), "ses_focused");
});

test("tabSessionId returns null for bot and plugin tabs", () => {
  const ctx = baseCtx();
  assert.equal(tabSessionId({ kind: "bot", botId: "bot1" }, ctx), null);
  assert.equal(tabSessionId({ kind: "bot", botId: "bot1", section: "config" }, ctx), null);
  assert.equal(tabSessionId({ kind: "plugin", pluginId: "octo.turn-auditor", viewId: "inspector" }, ctx), null);
});

test("tabTintIndex returns tint index for scoped tabs and undefined for untinted tabs", () => {
  const ctx = baseCtx();
  assert.equal(tabTintIndex({ kind: "session", sessionId: "ses_chat" }, ctx), sessionTintIndex("ses_chat"));
  assert.equal(tabTintIndex({ kind: "chat" }, ctx), sessionTintIndex("ses_chat"));
  assert.equal(tabTintIndex({ kind: "tool", tool: "files" }, ctx), sessionTintIndex("ses_focused"));
  assert.equal(tabTintIndex({ kind: "tool", tool: "sessions" }, ctx), undefined);
  assert.equal(tabTintIndex(null, ctx), undefined);
});

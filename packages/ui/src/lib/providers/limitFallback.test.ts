import assert from "node:assert/strict";
import test from "node:test";
import type { Provider, ProviderList } from "@octo/agent-client";
import {
  MAX_LIMIT_FALLBACK,
  appendFallback,
  describeFallbackEntry,
  fallbackExclusionSet,
  moveFallback,
  pruneFallbackForOrchestrator,
  removeFallbackAt,
} from "./limitFallback";
import { API_PROVIDER, OPENCODE_API_PROVIDER } from "./providersMore";

const mkProvider = (id: string, label: string, extra: Partial<Provider> = {}): Provider => ({
  id,
  kind: "agent",
  label,
  state: "ready",
  reason: "",
  install_hint: "",
  login_hint: "",
  models: [],
  default_model: "",
  flat_rate: true,
  ...extra,
});

const snapshot: ProviderList = {
  connected: 4,
  suggested: { orchestrator: "acp:claude-code", fast: "claude-haiku-5-5", balanced: "claude-sonnet-5-5", deep: "claude-opus-5-5" },
  providers: [
    mkProvider("claude-code", "Claude Code · Personal"),
    mkProvider("claude-code@work", "Claude Code · Work", { account_of: "claude-code", account_id: "work" }),
    mkProvider("codex@second", "Codex · Second", { account_of: "codex", account_id: "second", state: "not_logged_in" }),
    mkProvider("copilot", "GitHub Copilot", {
      limit: { reached_at: "2026-11-26T10:00:00Z", resets_at: "2026-11-26T15:05:00" },
    }),
    mkProvider(API_PROVIDER, "Anthropic API", { kind: "api", flat_rate: false }),
    mkProvider(OPENCODE_API_PROVIDER, "OpenCode API", {
      kind: "api",
      state: "ready",
      flat_rate: false,
      accepts_custom_model: true,
      models: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", source: "catalogue" }],
    }),
  ],
};

test("appendFallback dedupes, rejects self-reference, and enforces max 4", () => {
  let list: string[] = [];
  list = appendFallback(list, "acp:claude-code", "acp:claude-code");
  assert.deepEqual(list, []);

  list = appendFallback(list, "acp:claude-code@work", "acp:claude-code");
  list = appendFallback(list, "acp:claude-code@work", "acp:claude-code");
  list = appendFallback(list, "acp:codex@second", "acp:claude-code");
  list = appendFallback(list, "acp:copilot", "acp:claude-code");
  list = appendFallback(list, "opencode:claude-sonnet-4-5", "acp:claude-code");
  assert.equal(list.length, MAX_LIMIT_FALLBACK);

  const over = appendFallback(list, "claude-sonnet-5-5", "acp:claude-code");
  assert.deepEqual(over, list);
});

test("removeFallbackAt and moveFallback reorder cleanly and clamp bounds", () => {
  const start = ["a", "b", "c"];
  assert.deepEqual(moveFallback(start, 0, -1), start);
  assert.deepEqual(moveFallback(start, 2, 1), start);
  assert.deepEqual(moveFallback(start, 2, -1), ["a", "c", "b"]);
  assert.deepEqual(moveFallback(start, 0, 1), ["b", "a", "c"]);
  assert.deepEqual(removeFallbackAt(start, 1), ["a", "c"]);
  assert.deepEqual(removeFallbackAt(start, 9), start);
});

test("pruneFallbackForOrchestrator drops self-reference and duplicates", () => {
  assert.deepEqual(pruneFallbackForOrchestrator(["acp:claude-code@work", "acp:codex", "acp:codex", "acp:copilot"], "acp:claude-code@work"), [
    "acp:codex",
    "acp:copilot",
  ]);
  assert.deepEqual(pruneFallbackForOrchestrator(undefined, "acp:claude-code"), []);
});

test("fallbackExclusionSet combines orchestrator and selected fallback refs", () => {
  const set = fallbackExclusionSet("acp:claude-code", ["acp:claude-code@work", "opencode:claude-sonnet-4-5"]);
  assert.equal(set.has("acp:claude-code"), true);
  assert.equal(set.has("acp:claude-code@work"), true);
  assert.equal(set.has("opencode:claude-sonnet-4-5"), true);
  assert.equal(set.has("acp:copilot"), false);
});

test("describeFallbackEntry reports ready, logged_out, limited, metered, and unavailable", () => {
  const now = Date.parse("2026-11-26T11:00:00");

  const ready = describeFallbackEntry("acp:claude-code@work", snapshot, undefined, now);
  assert.equal(ready.status, "ready");
  assert.equal(ready.usable, true);
  assert.equal(ready.metered, false);
  assert.equal(ready.label, "Claude Code · Work");

  const loggedOut = describeFallbackEntry("acp:codex@second", snapshot, undefined, now);
  assert.equal(loggedOut.status, "logged_out");
  assert.equal(loggedOut.usable, false);
  assert.equal(loggedOut.statusText, "Not logged in");

  const limited = describeFallbackEntry("acp:copilot", snapshot, undefined, now);
  assert.equal(limited.status, "limited");
  assert.equal(limited.usable, false);
  assert.equal(limited.statusText, "Limit reached until 15:05");

  const afterReset = describeFallbackEntry("acp:copilot", snapshot, undefined, Date.parse("2026-11-26T16:00:00"));
  assert.equal(afterReset.status, "ready");
  assert.equal(afterReset.usable, true);

  const metered = describeFallbackEntry("opencode:claude-sonnet-4-5", snapshot, undefined, now);
  assert.equal(metered.status, "metered");
  assert.equal(metered.metered, true);
  assert.equal(metered.usable, true);
  assert.equal(metered.statusText, "Metered API · Ready");

  const missing = describeFallbackEntry("acp:grok", snapshot, undefined, now);
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.usable, false);
  assert.equal(missing.statusText, "Not installed");

  const noKeyList: ProviderList = {
    ...snapshot,
    providers: snapshot.providers.map((p) => (p.id === OPENCODE_API_PROVIDER ? { ...p, state: "not_connected" } : p)),
  };
  const noKey = describeFallbackEntry("opencode:claude-sonnet-4-5", noKeyList, undefined, now);
  assert.equal(noKey.status, "unavailable");
  assert.equal(noKey.usable, false);
  assert.equal(noKey.statusText, "No API key");
});

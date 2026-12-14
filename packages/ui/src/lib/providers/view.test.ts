import assert from "node:assert/strict";
import test from "node:test";
import type { Provider, ProviderModel } from "@octo/agent-client";
import {
  billingLine,
  connectSubtitle,
  defaultProviderId,
  foldModels,
  groupOf,
  modelsSummary,
  primaryAction,
  providerGroups,
  providerKindSubtitle,
  providerSettingsGroups,
  providerSummaryLine,
  reasonLine,
  rowStatus,
  stateTone,
} from "./view";

const models = (n: number): ProviderModel[] => Array.from({ length: n }, (_, i) => ({ id: `m${i}`, label: `m${i}`, source: "manifest" }));
const p = (id: string, state: Provider["state"], over: Partial<Provider> = {}): Provider => ({
  id,
  kind: "agent",
  label: id,
  state,
  reason: "",
  install_hint: "",
  login_hint: "",
  models: [],
  default_model: "",
  flat_rate: true,
  ...over,
});

const set: Provider[] = [
  p("api", "not_connected", { kind: "api", flat_rate: false }),
  p("claude", "ready", { models: models(16) }),
  p("copilot", "not_logged_in", { models: models(7) }),
  p("codex", "ready"),
  p("cursor", "not_installed"),
  p("pi", "not_installed"),
  p("broken", "error", { reason: "agent exited" }),
];
const at = (i: number): Provider => {
  const x = set[i];
  if (!x) throw new Error(`no provider ${i}`);
  return x;
};

test("groupOf: ready is connected, a lapsed login or an error needs attention, the rest is not set up", () => {
  assert.deepEqual(
    set.map((x) => groupOf(x)),
    ["not_set_up", "connected", "attention", "connected", "not_set_up", "not_set_up", "attention"],
  );
});

test("rowStatus: one short line per state", () => {
  assert.equal(rowStatus(at(1)), "Ready · 16 models");
  assert.equal(rowStatus(at(3)), "Ready");
  assert.equal(rowStatus(p("x", "ready", { models: models(1) })), "Ready · 1 model");
  assert.equal(rowStatus(at(2)), "Not logged in");
  assert.equal(rowStatus(at(4)), "Not installed");
  assert.equal(rowStatus(at(0)), "Not set up");
});

test("rowStatus/stateTone (R5-4): a ready agent whose login is not checked does not read Ready", () => {
  const copilot = p("copilot", "ready", { login: "unchecked", models: models(3) });
  assert.equal(rowStatus(copilot), "Login not checked · 3 models");
  assert.equal(rowStatus(p("copilot", "ready", { login: "unchecked" })), "Login not checked");
  assert.equal(stateTone(copilot), "warn");
  assert.equal(rowStatus(p("claude", "ready", { login: "ok", models: models(2) })), "Ready · 2 models");
  assert.equal(stateTone(p("claude", "ready", { login: "ok" })), "ok");
  assert.equal(rowStatus(p("api", "ready", { kind: "api", login: "unchecked" })), "Ready");
});

test("providerGroups: fixed order, empty groups omitted, 'Not set up' folded to one row when something is connected", () => {
  const g = providerGroups(set);
  assert.deepEqual(
    g.map((x) => x.id),
    ["connected", "attention", "not_set_up"],
  );
  assert.deepEqual(
    g[0]?.rows.map((r) => r.id),
    ["claude", "codex"],
  );
  assert.equal(g[2]?.rows.length, 0);
  assert.equal(g[2]?.foldedLabel, "3 more providers can be added");
  assert.equal(g[2]?.foldable, false);
});

test("providerGroups: opened by the row, or holding the selection, the group lists its rows", () => {
  const open = providerGroups(set, { expanded: true })[2];
  assert.deepEqual(
    open?.rows.map((r) => r.id),
    ["api", "cursor", "pi"],
  );
  assert.equal(open?.foldedLabel, null);
  assert.equal(open?.foldable, true);
  assert.equal(providerGroups(set, { selectedId: "cursor" })[2]?.rows.length, 3);
});

test("providerGroups: nothing connected shows every row; agents only say 'agents'", () => {
  const none = providerGroups(set.filter((x) => groupOf(x) !== "connected"));
  assert.deepEqual(
    none.map((x) => [x.id, x.rows.length, x.foldedLabel]),
    [
      ["attention", 2, null],
      ["not_set_up", 3, null],
    ],
  );
  const agents = providerGroups([at(1), p("a", "not_installed"), p("b", "not_installed")])[1];
  assert.equal(agents?.foldedLabel, "2 more agents can be added");
  assert.equal(providerGroups([at(1), p("a", "not_installed")])[1]?.foldedLabel, "1 more agent can be added");
});

test("rows carry the experimental mark and the tone", () => {
  const row = providerGroups([p("ag", "ready", { experimental: true, models: models(2) })])[0]?.rows[0];
  assert.deepEqual(row, { id: "ag", label: "ag", status: "Ready · 2 models", tone: "ok", experimental: true });
});

test("defaultProviderId: the first row of the first group", () => {
  assert.equal(defaultProviderId(set), "claude");
  assert.equal(defaultProviderId(set.filter((x) => groupOf(x) !== "connected")), "copilot");
  assert.equal(defaultProviderId([]), undefined);
});

test("primaryAction: one action per state", () => {
  assert.equal(primaryAction(at(1)), null);
  assert.equal(primaryAction(at(0)), "Connect");
  assert.equal(primaryAction(at(2)), "Check again");
  assert.equal(primaryAction(at(4)), "Check again");
  assert.equal(primaryAction(at(6)), "Check again");
  assert.equal(primaryAction(p("router", "error", { kind: "router" })), "Connect");
});

test("billingLine and reasonLine never talk about environment variables", () => {
  assert.match(billingLine(at(1)), /subscription/);
  assert.match(billingLine(at(0)), /API key/);
  for (const x of set) assert.doesNotMatch(reasonLine(x), /[A-Z]{3,}_[A-Z_]+/);
  assert.equal(reasonLine(at(1)), "");
  assert.equal(reasonLine(at(6)), "Not working: agent exited.");
});

test("modelsSummary and foldModels", () => {
  const now = Date.parse("2026-11-11T14:00:00Z");
  assert.equal(modelsSummary({ models: models(16), models_refreshed_at: "2026-11-11T12:00:00Z" }, now), "16 models · updated 2h ago");
  assert.equal(modelsSummary({ models: [] }, now), "No models listed");
  assert.equal(foldModels(models(16), false).hidden, 10);
  assert.equal(foldModels(models(16), false).shown.length, 6);
  assert.equal(foldModels(models(16), true).shown.length, 16);
  assert.equal(foldModels(models(6), false).hidden, 0);
});

test("connectSubtitle: Ollama alone is said to be connected and not enough", () => {
  assert.match(connectSubtitle([{ kind: "ollama", state: "ready" }]), /^Ollama is connected\. Projects also need/);
  assert.match(connectSubtitle([]), /^Octo needs one of these/);
  assert.match(connectSubtitle([{ kind: "ollama", state: "not_installed" }]), /^Octo needs one of these/);
  assert.match(connectSubtitle([{ kind: "ollama", state: "not_running" }]), /^Octo needs one of these/);
});

// The QA finding: Ollama read "Ready · 4 models" while nothing listened on its port. The harness now says not_running.
test("not running: says so, needs attention in the warn tone, offers Check again and the start command's reason", () => {
  const ollama = p("ollama", "not_running", {
    kind: "ollama",
    models: models(4),
    reason: "Ollama is not running.",
    problem: { message: "Ollama is not running.", hint: "Start it, then check again.", command: "ollama serve", action: "recheck_provider" },
  });
  assert.equal(rowStatus(ollama), "Not running");
  assert.equal(groupOf(ollama), "attention");
  assert.equal(primaryAction(ollama), "Check again");
  assert.equal(reasonLine(ollama), "Ollama is not running. Start it, then check again.");
  const api = p("api", "not_running", { kind: "api", problem: { message: "The model server is not running.", hint: "Start it, then check again." } });
  assert.equal(primaryAction(api), "Check again");
});

test("providerDisplayLabel strips redundant (experimental) suffix only when marked experimental", () => {
  const gemini = p("gemini", "ready", { label: "Gemini CLI (experimental)", experimental: true });
  const row = providerGroups([gemini])[0]?.rows[0];
  assert.equal(row?.label, "Gemini CLI");
  assert.equal(row?.experimental, true);
  assert.equal(providerGroups([p("x", "ready", { label: "Tool (experimental)", experimental: false })])[0]?.rows[0]?.label, "Tool (experimental)");
});

test("providerGroups includes total member count even when folded", () => {
  const g = providerGroups(set);
  assert.deepEqual(
    g.map((x) => [x.id, x.count]),
    [
      ["connected", 2],
      ["attention", 2],
      ["not_set_up", 3],
    ],
  );
});

test("providerSummaryLine produces concise one-line descriptions for SettingsRow", () => {
  assert.equal(providerSummaryLine(p("ollama", "ready", { kind: "ollama", models: models(4) })), "Local model server · 4 models");
  assert.equal(providerSummaryLine(p("claude", "ready", { models: models(16) })), "Coding agent · 16 models · Subscription");
  assert.equal(providerSummaryLine(p("gemini", "ready")), "Coding agent · Subscription");
  assert.equal(providerSummaryLine(p("copilot", "not_logged_in")), "Coding agent · Subscription");
  assert.equal(providerSummaryLine(p("api", "not_connected", { kind: "api", flat_rate: false })), "API key · Per token");
});

test("providerSettingsGroups partitions in one pass and computes foldedNames", () => {
  const folded = providerSettingsGroups(set);
  assert.deepEqual(
    folded.map((g) => [g.id, g.count, g.providers.length, g.foldedLabel, g.foldedNames, g.foldable]),
    [
      ["connected", 2, 2, null, "", false],
      ["attention", 2, 2, null, "", false],
      ["not_set_up", 3, 0, "3 more providers can be added", "api, cursor, pi", false],
    ],
  );
  const open = providerSettingsGroups(set, { expanded: true });
  assert.deepEqual(
    open[2]?.providers.map((x) => x.id),
    ["api", "cursor", "pi"],
  );
  assert.equal(open[2]?.foldable, true);
  assert.equal(open[2]?.foldedNames, "");
});

test("API providers support both per-token (Zen) and subscription (Go) billing copy", () => {
  const zen = p("opencode-api", "ready", { kind: "api", flat_rate: false, models: models(9) });
  const go = p("opencode-api", "ready", { kind: "api", flat_rate: true, models: models(5) });
  assert.equal(providerKindSubtitle(zen), "API key · Per token");
  assert.equal(providerKindSubtitle(go), "API key · Subscription");
  assert.equal(providerSummaryLine(zen), "API key · 9 models · Per token");
  assert.equal(providerSummaryLine(go), "API key · 5 models · Subscription");
  assert.match(billingLine(zen), /Per token/);
  assert.match(billingLine(go), /subscription/);
  const down = p("opencode-api", "not_connected", { kind: "api", flat_rate: false });
  assert.match(reasonLine(down), /OpenCode API key/);
  assert.doesNotMatch(reasonLine(down), /[A-Z]{3,}_[A-Z_]+/);
});

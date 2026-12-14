import assert from "node:assert/strict";
import test from "node:test";
import type { BridgeConfig, Plugin, ProviderList, SettingsView } from "@octo/agent-client";
import { deriveProviders } from "./derive";
import { canRun, chipLabel, chipParts } from "./providers";
import { modelName, tidyAgentLabel } from "../models";
import { agentLabelOf } from "../errors/words";
import { API_PROVIDER, OPENCODE_API_PROVIDER, ROUTER_PROVIDER, connectAction, providerOf, stateText } from "./providersMore";
import { extraReason } from "./reasons";

const config = (over: Partial<BridgeConfig> = {}): BridgeConfig => ({
  default_models: { orchestrator: "claude-sonnet-5-5", fast: "claude-haiku-5-5", balanced: "claude-sonnet-5-5", deep: "claude-opus-5-5" },
  default_max_depth: 3,
  ...over,
});

const plugins: Plugin[] = [
  {
    name: "agents",
    version: "1",
    description: "",
    language_servers: [],
    tool_servers: [],
    errors: [],
    agents: [
      {
        id: "claude-code",
        label: "Claude Code",
        available: true,
        logged_in: true,
        models: ["claude-opus-5-5", "claude-sonnet-5-5"],
        default_model: "claude-sonnet-5-5",
      },
      { id: "copilot", label: "GitHub Copilot", available: true, logged_in: false, hint: "Run `copilot` and type /login." },
      { id: "grok", label: "Grok", available: false, unavailable_reason: "grok: command not found", install_hint: "npm install -g grok" },
    ],
  },
  // A second plugin listing the same agent does not duplicate it.
  {
    name: "dup",
    version: "1",
    description: "",
    language_servers: [],
    tool_servers: [],
    errors: [],
    agents: [{ id: "copilot", label: "Copilot again", available: true }],
  },
];

const settings = (keySet: boolean, router = false): SettingsView => ({
  restart_required: [],
  settings: [
    { id: "ANTHROPIC_API_KEY", kind: "secret", label: "Anthropic API key", group: "keys", set: keySet, source: "file", applies: "restart", editable: true },
    {
      id: "OCTO_ROUTER_ENABLED",
      kind: "bool",
      label: "Use the Octo router",
      group: "router",
      value: router,
      source: "file",
      applies: "restart",
      editable: true,
    },
  ],
});

test("deriveProviders: api, router, then each agent once with its state and hints", () => {
  const list = deriveProviders({ config: config({ builtin_loop: { available: false, reason: "no key" } }), plugins, settings: settings(false) });
  assert.deepEqual(
    list.providers.map((p) => [p.id, p.kind, p.state]),
    [
      [API_PROVIDER, "api", "not_connected"],
      [ROUTER_PROVIDER, "router", "not_connected"],
      ["claude-code", "agent", "ready"],
      ["copilot", "agent", "not_logged_in"],
      ["grok", "agent", "not_installed"],
    ],
  );
  assert.equal(list.connected, 1);
  const grok = list.providers.find((p) => p.id === "grok");
  assert.equal(grok?.install_hint, "npm install -g grok");
  assert.equal(grok?.reason, "grok: command not found");
  assert.equal(list.providers.find((p) => p.id === "copilot")?.login_hint, "Run `copilot` and type /login.");
  // Decision 53 c: one agent connected → it runs everything.
  assert.deepEqual(list.suggested, { orchestrator: "acp:claude-code", fast: "acp:claude-code", balanced: "acp:claude-code", deep: "acp:claude-code" });
  // The agent's default model is listed with the others, once.
  assert.deepEqual(
    list.providers.find((p) => p.id === "claude-code")?.models.map((m) => m.label),
    ["Sonnet 5.5", "Opus 5.5"],
  );
});

test("deriveProviders: a key makes the API ready with the default tiers; unknown reads as connected", () => {
  const withKey = deriveProviders({ config: config(), plugins: [], settings: settings(true) });
  assert.equal(withKey.providers[0]?.state, "ready");
  assert.deepEqual(
    withKey.providers[0]?.models.map((m) => m.id),
    ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"],
  );
  assert.equal(withKey.suggested.orchestrator, "claude-sonnet-5-5");
  // An old harness without builtin_loop and without settings: never locked out.
  assert.equal(deriveProviders({ config: config(), plugins: [] }).connected, 1);
  // Router switched on but not seen by the harness: an error with a reason.
  const router = deriveProviders({ config: config(), plugins: [], settings: settings(false, true) }).providers[1];
  assert.equal(router?.state, "error");
  assert.ok(router?.reason);
  assert.equal(deriveProviders({ config: config({ router: true }), plugins: [] }).providers[1]?.state, "ready");
});

test("stateText and connectAction", () => {
  assert.equal(stateText("not_logged_in"), "Not logged in");
  assert.equal(connectAction({ state: "ready", kind: "api" }), "Manage");
  assert.equal(connectAction({ state: "not_connected", kind: "api" }), "Connect");
  assert.equal(connectAction({ state: "not_logged_in", kind: "agent" }), "How to connect");
  assert.equal(connectAction({ state: "not_installed", kind: "agent" }), "How to connect");
  assert.equal(connectAction({ state: "error", kind: "router" }), "Reconnect");
});

const list: ProviderList = deriveProviders({ config: config(), plugins, settings: settings(true) });

test("chipLabel names agent models as 'Agent · Model'", () => {
  assert.equal(chipLabel("acp:claude-code/claude-opus-5-5", list), "Claude Code · Opus 5.5");
  assert.equal(chipLabel("acp:claude-code", list), "Claude Code");
  // G14: an agent's own remark is not part of the name; an unlisted "default" reads like a name.
  assert.equal(tidyAgentLabel("Default (recommended)"), "Default");
  assert.equal(tidyAgentLabel("default"), "Default");
  assert.equal(tidyAgentLabel("Opus 5.5"), "Opus 5.5");
  assert.equal(chipLabel("acp:claude-code/default", list).endsWith("· Default"), true);
  assert.equal(chipLabel("claude-haiku-5-5", list), "Haiku 5.5");
  assert.equal(chipLabel("openai/gpt-x", list), "gpt-x");
  assert.equal(chipLabel("acp:claude-code/claude-opus-5-5", null), "Claude Code · Opus 5.5");
});

test("canRun: only what a ready provider runs", () => {
  assert.equal(canRun(list, "acp:claude-code/claude-opus-5-5"), true);
  assert.equal(canRun(list, "acp:claude-code/nope"), false);
  assert.equal(canRun(list, "acp:copilot"), false);
  assert.equal(canRun(list, "claude-sonnet-5-5"), true);
  assert.equal(canRun(list, ""), false);
  const agentsOnly = deriveProviders({ config: config(), plugins, settings: settings(false) });
  assert.equal(canRun(agentsOnly, "claude-sonnet-5-5"), false);
  assert.equal(canRun(agentsOnly, "acp:claude-code"), true);
});

test("providerOf: the provider a setting runs on", () => {
  assert.equal(providerOf(list, "acp:claude-code/claude-opus-5-5")?.id, "claude-code");
  assert.equal(providerOf(list, "claude-sonnet-5-5")?.id, API_PROVIDER);
});

test("extraReason drops a reason that only repeats the state", () => {
  assert.equal(extraReason({ state: "not_logged_in", reason: "not logged in" }), "");
  assert.equal(extraReason({ state: "not_installed", reason: "grok: command not found on PATH" }), "grok: command not found on PATH");
  assert.equal(extraReason({ state: "ready", reason: "" }), "");
});

test("item 10: an agent model's chip label splits so the provider gives way first", () => {
  assert.deepEqual(chipParts(chipLabel("acp:claude-code/claude-opus-5-5", list)), { provider: "Claude Code · ", model: "Opus 5.5" });
  assert.equal(chipParts(chipLabel("claude-haiku-5-5", list)), null);
  assert.equal(chipParts("Claude Code"), null);
  assert.equal(chipParts(" · Opus"), null);
  assert.equal(chipParts("Claude Code · "), null);
});

test("multi-slash ACP model ids preserve provider/model boundary (e.g. opencode/big-pickle)", () => {
  const ocList: ProviderList = {
    providers: [
      {
        id: "opencode",
        kind: "agent",
        label: "OpenCode",
        state: "ready",
        reason: "",
        install_hint: "",
        login_hint: "",
        models: [
          { id: "opencode/big-pickle", label: "Big Pickle", source: "advertised" },
          { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4", source: "advertised" },
        ],
        default_model: "opencode/big-pickle",
        flat_rate: true,
      },
    ],
    connected: 1,
    suggested: { orchestrator: "acp:opencode/opencode/big-pickle", fast: "", balanced: "", deep: "" },
  };
  assert.equal(chipLabel("acp:opencode/opencode/big-pickle", ocList), "OpenCode · Big Pickle");
  assert.equal(chipLabel("acp:opencode/opencode/big-pickle", null), "OpenCode · Big Pickle");
  assert.notEqual(chipLabel("acp:opencode/opencode/big-pickle", ocList), "OpenCode · Opencode");
  assert.equal(canRun(ocList, "acp:opencode/opencode/big-pickle"), true);
  assert.equal(canRun(ocList, "acp:opencode/anthropic/claude-sonnet-4"), true);
  assert.equal(canRun(ocList, "acp:opencode/opencode/unknown"), false);
});

test("canRun: the Ollama tier runs only while Ollama answers", () => {
  const ollama = (state: "ready" | "not_running"): ProviderList => ({
    connected: 0,
    suggested: { orchestrator: "", fast: "", balanced: "", deep: "" },
    providers: [
      { id: "ollama", kind: "ollama", label: "Ollama", state, reason: "", install_hint: "", login_hint: "", models: [], default_model: "", flat_rate: true },
    ],
  });
  assert.equal(canRun(ollama("ready"), "small"), true);
  assert.equal(canRun(ollama("not_running"), "small"), false);
  assert.equal(canRun(ollama("not_running"), "ollama:qwen2.5-coder:3b"), false);
  assert.equal(stateText("not_running"), "Not running");
});

test("an account's model reads 'Agent · Account / Model' in the chip and a short chip keeps the account", () => {
  const accounts: ProviderList = {
    connected: 2,
    suggested: { orchestrator: "", fast: "", balanced: "", deep: "" },
    providers: [
      {
        id: "claude-code",
        kind: "agent",
        label: "Claude Code · Personal",
        state: "ready",
        reason: "",
        install_hint: "",
        login_hint: "",
        models: [{ id: "opus", label: "Opus 5.5", source: "manifest" }],
        default_model: "",
        flat_rate: true,
      },
      {
        id: "claude-code@work",
        kind: "agent",
        label: "Claude Code · Work",
        state: "ready",
        reason: "",
        install_hint: "",
        login_hint: "",
        models: [{ id: "opus", label: "Opus 5.5", source: "manifest" }],
        default_model: "",
        flat_rate: true,
      },
    ],
  };
  assert.equal(chipLabel("acp:claude-code@work/opus", accounts), "Claude Code · Work / Opus 5.5");
  assert.equal(chipLabel("acp:claude-code/opus", accounts), "Claude Code · Personal / Opus 5.5");
  assert.equal(chipLabel("acp:claude-code@work", accounts), "Claude Code · Work");
  // A short chip drops the agent's name and keeps the account with the model: "Work / Opus 5.5".
  assert.deepEqual(chipParts("Claude Code · Work / Opus 5.5"), { provider: "Claude Code · ", model: "Work / Opus 5.5" });
  assert.deepEqual(chipParts("Claude Code · Opus 5.5"), { provider: "Claude Code · ", model: "Opus 5.5" });
  // Without the list the label comes from the id: base label, then the account.
  assert.equal(modelName("acp:claude-code@work/opus"), "Claude Code · Work / Opus");
  assert.equal(modelName("acp:claude-code/opus"), "Claude Code · Opus");
  assert.equal(agentLabelOf("claude-code@my-team"), "Claude Code · My Team");
});

test("OpenCode API (opencode-api) and Anthropic API (api) work independently and together via opencode:<model>", () => {
  const mkApi = (state: "ready" | "not_connected"): ProviderList["providers"][number] => ({
    id: API_PROVIDER,
    kind: "api",
    label: "Anthropic API",
    state,
    reason: state === "ready" ? "" : "No API key",
    install_hint: "",
    login_hint: "",
    models: [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", source: "catalogue" }],
    default_model: "claude-sonnet-5-5",
    flat_rate: false,
  });
  const mkOpenCode = (state: "ready" | "not_connected" | "error", flatRate = false): ProviderList["providers"][number] => ({
    id: OPENCODE_API_PROVIDER,
    kind: "api",
    label: "OpenCode API",
    state,
    reason: state === "ready" ? "" : "No OpenCode API key is configured.",
    install_hint: "",
    login_hint: "Add an API key in Settings (OPENCODE_API_KEY).",
    models: [
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", source: "catalogue" },
      { id: "gpt-5.2-codex", label: "GPT-5.2 Codex", source: "catalogue" },
    ],
    default_model: "claude-sonnet-4-5",
    flat_rate: flatRate,
    accepts_custom_model: true,
  });

  const bothReady: ProviderList = {
    connected: 2,
    suggested: { orchestrator: "claude-sonnet-5-5", fast: "claude-sonnet-5-5", balanced: "claude-sonnet-5-5", deep: "claude-sonnet-5-5" },
    providers: [mkApi("ready"), mkOpenCode("ready")],
  };
  assert.equal(canRun(bothReady, "claude-sonnet-5-5"), true);
  assert.equal(canRun(bothReady, "opencode:claude-sonnet-4-5"), true);
  assert.equal(canRun(bothReady, "opencode:custom-model"), true);
  assert.equal(canRun(bothReady, "opencode:"), false);
  assert.equal(providerOf(bothReady, "claude-sonnet-5-5")?.id, API_PROVIDER);
  assert.equal(providerOf(bothReady, "opencode:gpt-5.2-codex")?.id, OPENCODE_API_PROVIDER);
  assert.equal(chipLabel("opencode:claude-sonnet-4-5", bothReady), "OpenCode API · Claude Sonnet 4.5");
  assert.equal(chipLabel("opencode:gpt-5.2-codex", null), "OpenCode API · GPT 5.2 Codex");
  assert.deepEqual(chipParts(chipLabel("opencode:claude-sonnet-4-5", bothReady)), { provider: "OpenCode API · ", model: "Claude Sonnet 4.5" });

  // OpenCode API ready alone does NOT unlock non-prefixed Anthropic models, and Anthropic API alone does NOT unlock opencode:* models.
  const onlyOpenCode: ProviderList = { ...bothReady, connected: 1, providers: [mkApi("not_connected"), mkOpenCode("ready", true)] };
  assert.equal(canRun(onlyOpenCode, "claude-sonnet-5-5"), false);
  assert.equal(canRun(onlyOpenCode, "opencode:gpt-5.2-codex"), true);

  const onlyApi: ProviderList = { ...bothReady, connected: 1, providers: [mkApi("ready"), mkOpenCode("error")] };
  assert.equal(canRun(onlyApi, "claude-sonnet-5-5"), true);
  assert.equal(canRun(onlyApi, "opencode:claude-sonnet-4-5"), false);
  assert.equal(providerOf(onlyApi, "opencode:claude-sonnet-4-5")?.id, OPENCODE_API_PROVIDER);
});

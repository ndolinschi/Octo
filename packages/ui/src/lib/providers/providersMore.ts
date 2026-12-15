import type { Provider, ProvidersResponse, ProviderState, SETTING_IDS } from "@octo/agent-client";
import { OPENCODE_API_PROVIDER, OPENCODE_MODEL_PREFIX, isReady, parseOpenCode } from "./providers";

/** The provider words and lookups the connect screens and lists use; `providers.ts` keeps only what the first paint needs. */

/** Ids of the non-agent providers (`GET /v1/providers` uses the same ones). */
export const API_PROVIDER = "api";
export { OPENCODE_API_PROVIDER, OPENCODE_MODEL_PREFIX, parseOpenCode };
export const ROUTER_PROVIDER = "router";

export const OPENCODE_ZEN_URL = "https://opencode.ai/zen/v1";
export const OPENCODE_GO_URL = "https://opencode.ai/zen/go/v1";

export type OpenCodeSdkMode = "auto" | "anthropic" | "openai";

export const OPENCODE_SDK_OPTIONS: readonly { id: OpenCodeSdkMode; label: string; title?: string }[] = [
  { id: "auto", label: "Auto (by model)", title: "Claude via Anthropic /messages, GPT/Codex via OpenAI /responses, others via /chat/completions" },
  { id: "anthropic", label: "Anthropic SDK" },
  { id: "openai", label: "OpenAI SDK" },
];

export type OpenCodeUrlPreset = "zen" | "go" | "custom";

export function openCodeUrlPreset(url: string): OpenCodeUrlPreset {
  const clean = url.trim().replace(/\/+$/, "").toLowerCase();
  if (!clean || clean === OPENCODE_ZEN_URL.toLowerCase()) return "zen";
  if (clean === OPENCODE_GO_URL.toLowerCase()) return "go";
  return "custom";
}

export function openCodeModelValue(modelId: string): string {
  return modelId.startsWith(OPENCODE_MODEL_PREFIX) ? modelId : `${OPENCODE_MODEL_PREFIX}${modelId}`;
}

export function providerModelValue(providerId: string, modelId: string): string {
  return providerId === OPENCODE_API_PROVIDER ? openCodeModelValue(modelId) : modelId;
}

type KeySettingId = (typeof SETTING_IDS)["anthropicApiKey"] | (typeof SETTING_IDS)["opencodeApiKey"];

export function apiProviderKeySettingId(providerId: string): KeySettingId {
  return providerId === OPENCODE_API_PROVIDER ? "OPENCODE_API_KEY" : "ANTHROPIC_API_KEY";
}

export function apiProviderKeyLabel(providerId: string): string {
  return providerId === OPENCODE_API_PROVIDER ? "OpenCode API key" : "Anthropic API key";
}

export function apiProviderKeyPlaceholder(providerId: string): string {
  return providerId === OPENCODE_API_PROVIDER ? "sk-…" : "sk-ant-…";
}

const STATE_TEXT: Record<ProviderState, string> = {
  ready: "Ready",
  not_connected: "Not set up",
  not_logged_in: "Not logged in",
  not_installed: "Not installed",
  not_supported: "Not supported",
  not_running: "Not running",
  error: "Not working",
};

/** Only a login the probe says is missing can be overridden ("Use anyway"); a missing command cannot. */
export function canUseAnyway(p: Pick<Provider, "kind" | "state">): boolean {
  return p.kind === "agent" && p.state === "not_logged_in";
}

/** What the "experimental" word says on hover (decision 2026-11-12). */
export const EXPERIMENTAL_TIP = "Octo has not tested this agent yet.";

/** The state as one or two words (rows, chips). */
export function stateText(state: ProviderState): string {
  return STATE_TEXT[state];
}

/**
 * R5-4: an agent whose login Octo cannot check (no probe: Copilot) is usable but not known to be logged in, so it does not
 * read "Ready" (a first request may still answer "not logged in"). An agent a session found logged out reads `not_logged_in`.
 */
export function loginUnchecked(p: Pick<Provider, "state"> & Partial<Pick<Provider, "kind" | "login">>): boolean {
  return p.kind === "agent" && p.state === "ready" && p.login === "unchecked";
}

/** `stateText` for a provider: "Login not checked" for a ready agent whose login is unknown. */
export function providerStateText(p: Pick<Provider, "state"> & Partial<Pick<Provider, "kind" | "login">>): string {
  return loginUnchecked(p) ? "Login not checked" : stateText(p.state);
}

/**
 * The button a provider row shows (decision 53): Connect when it never worked, Reconnect when it did and stopped. An agent
 * that was never set up (not installed, not logged in) has nothing to press: its sheet lists the commands, so "How to connect".
 */
export function connectAction(p: Pick<Provider, "state" | "kind">): "Connect" | "Reconnect" | "How to connect" | "Manage" | "" {
  if (p.state === "ready") return "Manage";
  if (p.state === "not_supported") return "";
  if (p.state === "error") return "Reconnect";
  if (p.kind === "agent") return "How to connect";
  return "Connect";
}

/** The provider a model value runs on (the connect screen and readiness notices say which one, decision 53 b). */
export function providerOf(list: ProvidersResponse, value: string): Provider | undefined {
  if (value === "small" || value.startsWith("ollama:")) {
    return list.providers.find((p) => p.kind === "ollama");
  }
  if (value.startsWith(OPENCODE_MODEL_PREFIX)) {
    return list.providers.find((p) => p.id === OPENCODE_API_PROVIDER);
  }
  if (value.startsWith("acp:")) {
    const id = value.slice(4).split("/")[0];
    return list.providers.find((p) => p.kind === "agent" && p.id === id);
  }
  return (
    list.providers.find(
      (p) => (p.kind === "router" || (p.kind === "api" && p.id !== OPENCODE_API_PROVIDER)) && isReady(p) && p.models.some((m) => m.id === value),
    ) ?? list.providers.find((p) => (p.kind === "router" || (p.kind === "api" && p.id !== OPENCODE_API_PROVIDER)) && isReady(p))
  );
}

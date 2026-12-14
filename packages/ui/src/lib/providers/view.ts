import type { Provider, ProviderModel, ProviderState } from "@octo/agent-client";
import { timeAgo } from "../format";
import { OPENCODE_API_PROVIDER, loginUnchecked, providerStateText } from "./providersMore";
import { plainReason } from "./reasons";

// Decision 89: Settings → Providers is a list and a detail. Everything the page decides is here, React-free.

export type ProviderGroupId = "connected" | "attention" | "not_set_up";
export type Tone = "ok" | "warn" | "err" | "muted";

const GROUP_LABEL: Record<ProviderGroupId, string> = { connected: "Connected", attention: "Needs attention", not_set_up: "Not set up" };
const GROUP_ORDER: readonly ProviderGroupId[] = ["connected", "attention", "not_set_up"];

/** Ready is connected; a login that lapsed or a provider that stopped working needs attention; the rest was never set up. */
export function groupOf(p: Pick<Provider, "state">): ProviderGroupId {
  switch (p.state) {
    case "ready":
      return "connected";
    case "not_logged_in":
    case "not_running":
    case "error":
      return "attention";
    case "not_installed":
    case "not_connected":
    case "not_supported":
      return "not_set_up";
  }
}

const TONE: Record<ProviderState, Tone> = {
  ready: "ok",
  not_logged_in: "warn",
  not_running: "warn",
  error: "err",
  not_installed: "muted",
  not_connected: "muted",
  not_supported: "muted",
};
export const stateTone = (p: Pick<Provider, "state"> & Partial<Pick<Provider, "kind" | "login">>): Tone => (loginUnchecked(p) ? "warn" : TONE[p.state]);

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The one dim line under a row's name: "Ready · 16 models", "Not logged in", "Not installed", "Not set up". */
export function rowStatus(p: Pick<Provider, "state" | "models"> & Partial<Pick<Provider, "kind" | "login">>): string {
  const word = providerStateText(p);
  if (p.state === "ready" && p.models.length > 0) return `${word} · ${count(p.models.length, "model")}`;
  return word;
}

const EXPERIMENTAL_SUFFIX = /\s*\(experimental\)\s*$/i;

/** Display name without a redundant "(experimental)" suffix when the provider already carries the experimental flag. */
export function providerDisplayLabel(p: Pick<Provider, "label"> & Partial<Pick<Provider, "experimental">>): string {
  return p.experimental ? p.label.replace(EXPERIMENTAL_SUFFIX, "") : p.label;
}

/** Short kind/billing subtitle for the detail header so the identity band carries balanced context. */
export function providerKindSubtitle(p: Pick<Provider, "kind" | "flat_rate">): string {
  switch (p.kind) {
    case "ollama":
      return "Local model server";
    case "router":
      return "Local model router";
    case "api":
      return p.flat_rate ? "API key · Subscription" : "API key · Per token";
    case "agent":
      return p.flat_rate ? "Coding agent · Subscription" : "Coding agent";
  }
}

/** One calm description line for a full-width provider SettingsRow (matching the Models tab pattern). */
export function providerSummaryLine(p: Pick<Provider, "kind" | "state" | "flat_rate" | "models">): string {
  if (p.state === "ready") {
    const models = p.models.length > 0 ? count(p.models.length, "model") : "";
    switch (p.kind) {
      case "ollama":
        return models ? `Local model server · ${models}` : "Local model server";
      case "router":
        return models ? `Local model router · ${models}` : "Local model router";
      case "api": {
        const parts = ["API key", ...(models ? [models] : []), p.flat_rate ? "Subscription" : "Per token"];
        return parts.join(" · ");
      }
      case "agent": {
        const parts = ["Coding agent", ...(models ? [models] : []), ...(p.flat_rate ? ["Subscription"] : [])];
        return parts.join(" · ");
      }
    }
  }
  return providerKindSubtitle(p);
}

export type ProviderRowView = { id: string; label: string; status: string; tone: Tone; experimental: boolean };
export type ProviderGroupView = {
  id: ProviderGroupId;
  label: string;
  /** Total members in this group, even while folded. */
  count: number;
  /** The rows to show: empty while the group is folded into its one summary row. */
  rows: ProviderRowView[];
  /** "6 more agents can be added" while folded, else null. */
  foldedLabel: string | null;
  /** The group can be folded again (it was opened by the summary row). */
  foldable: boolean;
};

export type ProviderSettingsGroupView = {
  id: ProviderGroupId;
  label: string;
  count: number;
  providers: readonly Provider[];
  foldedLabel: string | null;
  /** Comma-separated display names when folded, else "". */
  foldedNames: string;
  foldable: boolean;
};

const rowOf = (p: Provider): ProviderRowView => ({
  id: p.id,
  label: providerDisplayLabel(p),
  status: rowStatus(p),
  tone: stateTone(p),
  experimental: p.experimental === true,
});

function foldedLabel(members: readonly Provider[]): string {
  const noun = members.every((m) => m.kind === "agent") ? "agent" : "provider";
  return `${members.length} more ${noun}${members.length === 1 ? "" : "s"} can be added`;
}

/** Single-pass bucket partition by ProviderGroupId (avoids repeated filter scans across GROUP_ORDER). */
function bucketProviders(providers: readonly Provider[]): Record<ProviderGroupId, Provider[]> {
  const buckets: Record<ProviderGroupId, Provider[]> = { connected: [], attention: [], not_set_up: [] };
  for (const p of providers) buckets[groupOf(p)].push(p);
  return buckets;
}

/**
 * The list's groups in their fixed order, empty ones left out. "Not set up" is folded to one summary row when something is
 * connected, unless it was opened (`expanded`) or holds the selected provider.
 */
export function providerGroups(providers: readonly Provider[], opts: { expanded?: boolean; selectedId?: string | undefined } = {}): ProviderGroupView[] {
  const buckets = bucketProviders(providers);
  const anyConnected = buckets.connected.length > 0;
  const out: ProviderGroupView[] = [];
  for (const id of GROUP_ORDER) {
    const members = buckets[id];
    if (members.length === 0) continue;
    const fold = id === "not_set_up" && anyConnected && !opts.expanded && !members.some((m) => m.id === opts.selectedId);
    const foldable = id === "not_set_up" && anyConnected && !fold;
    out.push({
      id,
      label: GROUP_LABEL[id],
      count: members.length,
      rows: fold ? [] : members.map(rowOf),
      foldedLabel: fold ? foldedLabel(members) : null,
      foldable,
    });
  }
  return out;
}

/** Single-pass grouped view for Settings → Providers (avoids redundant row formatting and Map lookups). */
export function providerSettingsGroups(providers: readonly Provider[], opts: { expanded?: boolean } = {}): ProviderSettingsGroupView[] {
  const buckets = bucketProviders(providers);
  const anyConnected = buckets.connected.length > 0;
  const out: ProviderSettingsGroupView[] = [];
  for (const id of GROUP_ORDER) {
    const members = buckets[id];
    if (members.length === 0) continue;
    const fold = id === "not_set_up" && anyConnected && !opts.expanded;
    const foldable = id === "not_set_up" && anyConnected && !fold;
    out.push({
      id,
      label: GROUP_LABEL[id],
      count: members.length,
      providers: fold ? [] : members,
      foldedLabel: fold ? foldedLabel(members) : null,
      foldedNames: fold ? members.map((m) => providerDisplayLabel(m)).join(", ") : "",
      foldable,
    });
  }
  return out;
}

/**
 * The connect screen's line under its title (item 10). With Ollama ready and nothing else, "Connect a provider" over
 * "Connected: Ollama" read as a contradiction: the line says what Ollama does not cover.
 */
export function connectSubtitle(providers: readonly Pick<Provider, "kind" | "state">[]): string {
  const ready = providers.filter((p) => p.state === "ready");
  if (ready.length > 0 && ready.every((p) => p.kind === "ollama")) return "Ollama is connected. Projects also need a coding agent, an API key or the router.";
  return "Octo needs one of these: a coding agent on this computer, an API key, or the Octo router.";
}

/** The provider shown in the detail when none was picked: the first row of the first group. */
export function defaultProviderId(providers: readonly Provider[]): string | undefined {
  for (const g of GROUP_ORDER) {
    const first = providers.find((p) => groupOf(p) === g);
    if (first) return first.id;
  }
  return undefined;
}

/** The one filled button of a detail's title row (decision 89 d); null when there is nothing to do. */
export type PrimaryAction = "Connect" | "Check again";
export function primaryAction(p: Pick<Provider, "state" | "kind">): PrimaryAction | null {
  switch (p.state) {
    case "ready":
    case "not_supported":
      return null;
    case "not_connected":
      return p.kind === "ollama" ? null : "Connect";
    case "not_running":
      // Started in a terminal (the reason shows the command): what is left to press is looking again.
      return "Check again";
    case "not_logged_in":
    case "not_installed":
    case "error":
      // An agent's (or local Ollama server's) steps are in the pane itself; what is left to press is looking again.
      return p.kind === "agent" || p.kind === "ollama" ? "Check again" : "Connect";
  }
}

/** One line: what using this provider costs. */
export function billingLine(p: Pick<Provider, "kind" | "flat_rate">): string {
  if (p.kind === "ollama") return "Runs locally through Ollama: no token charge.";
  if (p.flat_rate) return "Included in your subscription: no charge per token.";
  return p.kind === "router" ? "Per token, billed through your Octo router key." : "Per token, billed to your API key.";
}

/** Why it is not ready, in plain words and without repeating the state; "" when the provider is ready. */
export function reasonLine(p: Pick<Provider, "state" | "kind" | "reason" | "problem"> & Partial<Pick<Provider, "id">>): string {
  switch (p.state) {
    case "ready":
      return "";
    case "not_supported": {
      const r = plainReason(p).trim();
      return r || "Octo can't use this agent.";
    }
    case "not_installed":
      if (p.kind === "ollama") return "Ollama is not installed on this computer yet. Install and start Ollama, then press Check again.";
      return "This agent is not on this computer yet. Install it and log in once in a terminal, then press Check again.";
    case "not_logged_in":
      return "Installed, but not logged in. Log in once in a terminal, then press Check again.";
    case "not_running": {
      const r = plainReason(p).trim() || "Nothing answers at its address.";
      const hint = p.problem?.hint?.trim() || "Start it, then check again.";
      return `${r} ${hint}`;
    }
    case "not_connected":
      if (p.kind === "ollama") return "Set the Ollama URL and completion model in Settings → Editor.";
      if (p.kind === "api") {
        return p.id === OPENCODE_API_PROVIDER
          ? "Add an OpenCode API key to use models from OpenCode Zen or Go."
          : "Add an API key to bill per token through your own account.";
      }
      return "Turn the Octo router on and add its provider key.";
    case "error": {
      const r = plainReason(p).trim();
      return r ? `Not working: ${r.replace(/\.$/, "")}.` : "Not working. Check again, or copy the diagnostic report from Privacy and data.";
    }
  }
}

/** "16 models" with when they were last looked up: "16 models · updated 2h ago". */
export function modelsSummary(p: Pick<Provider, "models" | "models_refreshed_at">, now: number): string {
  const n = p.models.length === 0 ? "No models listed" : count(p.models.length, "model");
  return p.models_refreshed_at ? `${n} · updated ${timeAgo(p.models_refreshed_at, now)}` : n;
}

export const MODELS_FOLDED = 6;

/** The models shown: all of them when `open`, else the first six; `hidden` is what "Show all" would add. */
export function foldModels(models: readonly ProviderModel[], open: boolean, limit = MODELS_FOLDED): { shown: readonly ProviderModel[]; hidden: number } {
  if (open || models.length <= limit) return { shown: models, hidden: 0 };
  return { shown: models.slice(0, limit), hidden: models.length - limit };
}

import type { Models, Provider, ProviderLimit, ProviderList } from "@octo/agent-client";
import { joinAgentModel, modelName, parseAcp } from "../models";
import { limitText } from "./accounts";
import { OPENCODE_API_PROVIDER, providerOf, providerStateText } from "./providersMore";
import { canRun } from "./providers";

export const MAX_LIMIT_FALLBACK = 4;

export type FallbackEntryStatus = "ready" | "limited" | "logged_out" | "unavailable" | "metered";

export type FallbackEntryInfo = {
  ref: string;
  resolved: string;
  label: string;
  status: FallbackEntryStatus;
  statusText: string;
  metered: boolean;
  usable: boolean;
  reason: string;
};

const TIER_LABELS: Record<string, string> = {
  fast: "Fast",
  balanced: "Balanced",
  deep: "Deep",
};

function resolveFallbackRef(ref: string, models?: Partial<Pick<Models, "fast" | "balanced" | "deep">>): string {
  if (ref === "fast" || ref === "balanced" || ref === "deep") {
    return models?.[ref]?.trim() ?? "";
  }
  return ref;
}

function activeLimit(limit: ProviderLimit | undefined, now: number): boolean {
  if (!limit) return false;
  if (!limit.resets_at) return true;
  const ms = Date.parse(limit.resets_at);
  return Number.isNaN(ms) || ms > now;
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

function providerLabelFor(ref: string, resolved: string, provider: Provider | undefined): string {
  const acp = parseAcp(resolved);
  if (acp && provider) {
    return acp.model ? joinAgentModel(provider.label, acp.model, provider.id) : provider.label;
  }
  if (ref in TIER_LABELS) {
    const tierName = TIER_LABELS[ref]!;
    return resolved ? `${tierName} (${modelName(resolved)})` : tierName;
  }
  if (provider?.id === OPENCODE_API_PROVIDER && resolved.startsWith("opencode:")) {
    return `OpenCode API · ${modelName(resolved.slice("opencode:".length))}`;
  }
  return modelName(ref);
}

/** Appends `ref` if non-empty, not equal to `orchestrator`, not duplicate, and below `MAX_LIMIT_FALLBACK`. */
export function appendFallback(list: readonly string[], ref: string, orchestrator?: string): string[] {
  const item = ref.trim();
  const orch = orchestrator?.trim() ?? "";
  if (!item || (orch && item === orch) || list.includes(item) || list.length >= MAX_LIMIT_FALLBACK) {
    return [...list];
  }
  return [...list, item];
}

/** Removes the fallback entry at `index`, returning a new array. */
export function removeFallbackAt(list: readonly string[], index: number): string[] {
  if (index < 0 || index >= list.length) return [...list];
  return list.filter((_, i) => i !== index);
}

/** Moves the fallback entry at `index` by `delta` (-1 up, +1 down), clamping inside the list bounds. */
export function moveFallback(list: readonly string[], index: number, delta: number): string[] {
  const to = index + delta;
  if (delta === 0 || index < 0 || index >= list.length || to < 0 || to >= list.length) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) {
    next.splice(to, 0, moved);
  }
  return next;
}

/** Removes empty, duplicate, or orchestrator-matching entries and trims to `MAX_LIMIT_FALLBACK`. */
export function pruneFallbackForOrchestrator(list: readonly string[] | undefined, orchestrator: string | undefined): string[] {
  if (!list?.length) return [];
  const orch = orchestrator?.trim() ?? "";
  const out: string[] = [];
  for (const raw of list) {
    const ref = raw.trim();
    if (!ref || (orch && ref === orch) || out.includes(ref)) continue;
    out.push(ref);
    if (out.length >= MAX_LIMIT_FALLBACK) break;
  }
  return out;
}

/** Set of model refs excluded from the fallback picker (active orchestrator + entries already selected). */
export function fallbackExclusionSet(orchestrator: string | undefined, list: readonly string[] | undefined): ReadonlySet<string> {
  const hidden = new Set<string>();
  const orch = orchestrator?.trim();
  if (orch) hidden.add(orch);
  for (const item of list ?? []) {
    const trimmed = item.trim();
    if (trimmed) hidden.add(trimmed);
  }
  return hidden;
}

/** Computes display label, readiness status badge, and metered/API flag for one fallback entry. */
export function describeFallbackEntry(
  ref: string,
  list: ProviderList | null | undefined,
  models?: Partial<Pick<Models, "fast" | "balanced" | "deep">>,
  now: number = Date.now(),
): FallbackEntryInfo {
  const resolved = resolveFallbackRef(ref, models);
  if (!resolved) {
    return {
      ref,
      resolved: "",
      label: providerLabelFor(ref, "", undefined),
      status: "unavailable",
      statusText: "Not set up",
      metered: false,
      usable: false,
      reason: "tier is not configured",
    };
  }
  if (!list) {
    return {
      ref,
      resolved,
      label: providerLabelFor(ref, resolved, undefined),
      status: "unavailable",
      statusText: "Checking...",
      metered: false,
      usable: false,
      reason: "providers unavailable",
    };
  }
  const provider = providerOf(list, resolved);
  const label = providerLabelFor(ref, resolved, provider);
  if (!provider) {
    return {
      ref,
      resolved,
      label,
      status: "unavailable",
      statusText: "Not installed",
      metered: false,
      usable: false,
      reason: parseAcp(resolved) ? "not installed" : "provider unavailable",
    };
  }
  const metered = !provider.flat_rate;
  if (!canRun(list, resolved)) {
    if (provider.state === "not_logged_in") {
      return {
        ref,
        resolved,
        label,
        status: "logged_out",
        statusText: "Not logged in",
        metered,
        usable: false,
        reason: "not logged in",
      };
    }
    if (provider.state === "not_connected") {
      return {
        ref,
        resolved,
        label,
        status: "unavailable",
        statusText: provider.kind === "api" ? "No API key" : "Not set up",
        metered,
        usable: false,
        reason: provider.kind === "api" ? "no API key configured" : "not connected",
      };
    }
    const text = providerStateText(provider);
    return {
      ref,
      resolved,
      label,
      status: "unavailable",
      statusText: text,
      metered,
      usable: false,
      reason: provider.reason || text.toLowerCase(),
    };
  }
  if (activeLimit(provider.limit, now)) {
    const limit = limitText(provider.limit, now);
    return {
      ref,
      resolved,
      label,
      status: "limited",
      statusText: capitalize(limit),
      metered,
      usable: false,
      reason: limit.replace(/^limit reached/, "at its usage limit"),
    };
  }
  if (metered) {
    return {
      ref,
      resolved,
      label,
      status: "metered",
      statusText: "Metered API · Ready",
      metered: true,
      usable: true,
      reason: "",
    };
  }
  return {
    ref,
    resolved,
    label,
    status: "ready",
    statusText: "Ready",
    metered: false,
    usable: true,
    reason: "",
  };
}

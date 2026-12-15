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

const TIER_LABELS: Record<string, string> = { fast: "Fast", balanced: "Balanced", deep: "Deep" };

function resolveFallbackRef(ref: string, models?: Partial<Pick<Models, "fast" | "balanced" | "deep">>): string {
  return ref === "fast" || ref === "balanced" || ref === "deep" ? (models?.[ref]?.trim() ?? "") : ref;
}

function activeLimit(limit: ProviderLimit | undefined, now: number): boolean {
  if (!limit) return false;
  if (!limit.resets_at) return true;
  const ms = Date.parse(limit.resets_at);
  return Number.isNaN(ms) || ms > now;
}

const cap = (s: string): string => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

function providerLabelFor(ref: string, resolved: string, provider: Provider | undefined): string {
  const acp = parseAcp(resolved);
  if (acp && provider) return acp.model ? joinAgentModel(provider.label, acp.model, provider.id) : provider.label;
  const tierName = TIER_LABELS[ref];
  if (tierName) return resolved ? `${tierName} (${modelName(resolved)})` : tierName;
  if (provider?.id === OPENCODE_API_PROVIDER && resolved.startsWith("opencode:")) {
    return `OpenCode API · ${modelName(resolved.slice("opencode:".length))}`;
  }
  return modelName(ref);
}

/** Appends `ref` if non-empty, not equal to `orchestrator`, not duplicate, and below `MAX_LIMIT_FALLBACK`. */
export function appendFallback(list: readonly string[], ref: string, orchestrator?: string): string[] {
  const item = ref.trim();
  const orch = orchestrator?.trim() ?? "";
  if (!item || (orch && item === orch) || list.includes(item) || list.length >= MAX_LIMIT_FALLBACK) return [...list];
  return [...list, item];
}

/** Removes the fallback entry at `index`, returning a new array. */
export function removeFallbackAt(list: readonly string[], index: number): string[] {
  return index < 0 || index >= list.length ? [...list] : list.filter((_, i) => i !== index);
}

/** Moves the fallback entry at `index` by `delta` (-1 up, +1 down), clamping inside the list bounds. */
export function moveFallback(list: readonly string[], index: number, delta: number): string[] {
  const to = index + delta;
  if (delta === 0 || index < 0 || index >= list.length || to < 0 || to >= list.length) return [...list];
  const next = [...list];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(to, 0, moved);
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
    const t = item.trim();
    if (t) hidden.add(t);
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
  const entry = (
    resolved: string,
    label: string,
    status: FallbackEntryStatus,
    statusText: string,
    metered: boolean,
    usable: boolean,
    reason: string,
  ): FallbackEntryInfo => ({ ref, resolved, label, status, statusText, metered, usable, reason });

  const resolved = resolveFallbackRef(ref, models);
  if (!resolved) return entry("", providerLabelFor(ref, "", undefined), "unavailable", "Not set up", false, false, "tier is not configured");
  if (!list) return entry(resolved, providerLabelFor(ref, resolved, undefined), "unavailable", "Checking...", false, false, "providers unavailable");
  const provider = providerOf(list, resolved);
  const label = providerLabelFor(ref, resolved, provider);
  if (!provider) return entry(resolved, label, "unavailable", "Not installed", false, false, parseAcp(resolved) ? "not installed" : "provider unavailable");
  const metered = !provider.flat_rate;
  if (!canRun(list, resolved)) {
    if (provider.state === "not_logged_in") return entry(resolved, label, "logged_out", "Not logged in", metered, false, "not logged in");
    if (provider.state === "not_connected") {
      return entry(
        resolved,
        label,
        "unavailable",
        provider.kind === "api" ? "No API key" : "Not set up",
        metered,
        false,
        provider.kind === "api" ? "no API key configured" : "not connected",
      );
    }
    const text = providerStateText(provider);
    return entry(resolved, label, "unavailable", text, metered, false, provider.reason || text.toLowerCase());
  }
  if (activeLimit(provider.limit, now)) {
    const limit = limitText(provider.limit, now);
    return entry(resolved, label, "limited", cap(limit), metered, false, limit.replace(/^limit reached/, "at its usage limit"));
  }
  if (metered) return entry(resolved, label, "metered", "Metered API · Ready", true, true, "");
  return entry(resolved, label, "ready", "Ready", false, true, "");
}

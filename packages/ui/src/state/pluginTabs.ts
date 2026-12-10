import { useSyncExternalStore } from "react";
import type { PluginSlotContext } from "./pluginSlots";

export type PluginPanelEntry = {
  readonly pluginId: string;
  readonly viewId: string;
  readonly title: string;
  readonly icon?: string | undefined;
  readonly render: (ctx: PluginSlotContext) => unknown;
};

const EMPTY_PANELS: readonly PluginPanelEntry[] = Object.freeze([]);

type StoredPanel = {
  readonly entry: PluginPanelEntry;
  readonly token: symbol;
};

const panels = new Map<string, StoredPanel>();
const listeners = new Set<() => void>();
const loadingPlugins = new Set<string>();
let cachedList: readonly PluginPanelEntry[] = EMPTY_PANELS;
let rev = 0;
let synced = false;

function panelKey(pluginId: string, viewId: string): string {
  return `${pluginId}:${viewId}`;
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function notify(): void {
  rev += 1;
  for (const cb of [...listeners]) cb();
}

function rebuild(): void {
  if (panels.size === 0) {
    cachedList = EMPTY_PANELS;
  } else {
    const entries = [...panels.values()].map((s) => s.entry);
    entries.sort((a, b) => compareStr(a.pluginId, b.pluginId) || compareStr(a.viewId, b.viewId));
    cachedList = Object.freeze(entries);
  }
  notify();
}

/** Records whether initial plugin panel synchronization has completed for workspace tab pruning. */
export function markPluginTabsSynced(value: boolean): void {
  if (synced === value) return;
  synced = value;
  notify();
}

/** Tracks transient reload/activation for a plugin so existing open dock tabs are not pruned mid-reload. */
export function setPluginPanelLoading(pluginId: string, loading: boolean): void {
  if (loading) {
    loadingPlugins.add(pluginId);
    return;
  }
  if (loadingPlugins.delete(pluginId)) {
    notify();
  }
}

/** True while initial plugin sync is pending, the plugin is actively reloading, or the panel is registered. */
export function isPluginPanelAllowed(pluginId: string, viewId: string): boolean {
  return !synced || loadingPlugins.has(pluginId) || panels.has(panelKey(pluginId, viewId));
}

/** Registers a plugin-provided dock panel and returns an idempotent disposer. */
export function registerPluginPanel(input: PluginPanelEntry): () => void {
  const key = panelKey(input.pluginId, input.viewId);
  const entry: PluginPanelEntry = {
    pluginId: input.pluginId,
    viewId: input.viewId,
    title: input.title,
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
    render: input.render,
  };
  const token = Symbol(key);
  panels.set(key, { entry, token });
  rebuild();

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = panels.get(key);
    if (current?.token !== token) return;
    panels.delete(key);
    rebuild();
  };
}

/** Removes all dock panels registered by `pluginId`. */
export function unregisterPluginPanels(pluginId: string): void {
  let removed = false;
  for (const [key, stored] of panels) {
    if (stored.entry.pluginId === pluginId) {
      panels.delete(key);
      removed = true;
    }
  }
  if (removed) rebuild();
}

/** Looks up a registered panel by plugin id and view id. */
export function getPluginPanel(pluginId: string, viewId: string): PluginPanelEntry | undefined {
  return panels.get(panelKey(pluginId, viewId))?.entry;
}

/** Returns a cached, deterministically sorted list of registered plugin panels (`useSyncExternalStore`-safe). */
export function listPluginPanels(): readonly PluginPanelEntry[] {
  return cachedList;
}

/** Monotonic revision counter for metadata stores (`useTabInfoContext`). */
export function getPluginTabsRevision(): number {
  return rev;
}

/** Subscribes to plugin panel additions/updates/removals (`useSyncExternalStore`-compatible). */
export function subscribePluginTabs(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** React hook returning the monotonic plugin panels revision for workspace layout pruning. */
export function usePluginTabsRevision(): number {
  return useSyncExternalStore(subscribePluginTabs, getPluginTabsRevision, getPluginTabsRevision);
}

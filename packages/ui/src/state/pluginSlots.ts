import type { ExtensionSlotName } from "@octo/agent-client";

export const VALID_EXTENSION_SLOTS: readonly ExtensionSlotName[] = [
  "sidebar.section",
  "header.actions",
  "chat.tool.result",
  "chat.turn.footer",
  "dock.panel",
  "settings.plugin",
];

const VALID_SLOT_SET: ReadonlySet<string> = new Set(VALID_EXTENSION_SLOTS);

export function isExtensionSlotName(value: string): value is ExtensionSlotName {
  return VALID_SLOT_SET.has(value);
}

export type PluginSlotContext = {
  slot: ExtensionSlotName;
  projectId?: string | null | undefined;
  sessionId?: string | null | undefined;
  turnId?: number | string | null | undefined;
  pluginId?: string | undefined;
  viewId?: string | undefined;
  toolUse?: { id: string; name: string; input: unknown } | undefined;
  toolResult?: { content: string; isError?: boolean | undefined; durationMs?: number | undefined } | undefined;
  output?: string | null | undefined;
  content?: string | null | undefined;
  data?: Record<string, unknown> | undefined;
  [key: string]: unknown;
};

export type SlotContribution = {
  readonly pluginId: string;
  readonly slot: ExtensionSlotName;
  readonly id: string;
  readonly order: number;
  readonly render: (ctx: PluginSlotContext) => unknown;
};

export type SlotContributionInput = {
  pluginId: string;
  slot: ExtensionSlotName;
  id?: string | undefined;
  order?: number | undefined;
  priority?: number | undefined;
  render: (ctx: PluginSlotContext) => unknown;
};

const EMPTY_SLOTS: readonly SlotContribution[] = Object.freeze([]);
const DEFAULT_ORDER = 100;

type StoredEntry = {
  readonly item: SlotContribution;
  readonly token: symbol;
};

const entriesBySlot = new Map<ExtensionSlotName, StoredEntry[]>();
const snapshotsBySlot = new Map<ExtensionSlotName, readonly SlotContribution[]>();
const slotListeners = new Map<ExtensionSlotName, Set<() => void>>();
const allListeners = new Set<() => void>();
let autoSeq = 0;

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareContributions(a: SlotContribution, b: SlotContribution): number {
  return a.order - b.order || compareStr(a.pluginId, b.pluginId) || compareStr(a.id, b.id);
}

function finiteOrder(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function rebuildSlot(slot: ExtensionSlotName, list: StoredEntry[]): void {
  if (list.length === 0) {
    entriesBySlot.delete(slot);
    snapshotsBySlot.delete(slot);
    return;
  }
  const sorted = [...list].sort((a, b) => compareContributions(a.item, b.item));
  entriesBySlot.set(slot, sorted);
  snapshotsBySlot.set(slot, Object.freeze(sorted.map((e) => e.item)));
}

function notifySlot(slot: ExtensionSlotName): void {
  const subs = slotListeners.get(slot);
  if (subs) for (const cb of [...subs]) cb();
  for (const cb of [...allListeners]) cb();
}

/** Registers a plugin contribution for a UI slot and returns an idempotent cleanup function. */
export function registerSlotContribution(input: SlotContributionInput): () => void {
  const order = finiteOrder(input.order) ?? finiteOrder(input.priority) ?? DEFAULT_ORDER;
  const trimmedId = input.id?.trim();
  const id = trimmedId && trimmedId.length > 0 ? trimmedId : `contrib-${++autoSeq}`;
  const item: SlotContribution = {
    pluginId: input.pluginId,
    slot: input.slot,
    id,
    order,
    render: input.render,
  };
  const token = Symbol(`${input.pluginId}:${input.slot}:${id}`);
  const existing = entriesBySlot.get(input.slot) ?? [];
  const filtered = existing.filter((e) => !(e.item.pluginId === input.pluginId && e.item.id === id));
  filtered.push({ item, token });
  rebuildSlot(input.slot, filtered);
  notifySlot(input.slot);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = entriesBySlot.get(input.slot);
    if (!current) return;
    const next = current.filter((e) => e.token !== token);
    if (next.length === current.length) return;
    rebuildSlot(input.slot, next);
    notifySlot(input.slot);
  };
}

/** Removes every slot contribution registered by `pluginId`. */
export function unregisterPluginSlots(pluginId: string): void {
  const changed: ExtensionSlotName[] = [];
  for (const [slot, list] of entriesBySlot) {
    const next = list.filter((e) => e.item.pluginId !== pluginId);
    if (next.length !== list.length) {
      rebuildSlot(slot, next);
      changed.push(slot);
    }
  }
  if (changed.length === 0) return;
  for (const slot of changed) {
    const subs = slotListeners.get(slot);
    if (subs) for (const cb of [...subs]) cb();
  }
  for (const cb of [...allListeners]) cb();
}

/** Returns a cached, referentially stable snapshot array for `slot` (`useSyncExternalStore`-safe). */
export function getSlotSnapshot(slot: ExtensionSlotName): readonly SlotContribution[] {
  return snapshotsBySlot.get(slot) ?? EMPTY_SLOTS;
}

/** Subscribes to changes in a single slot. */
export function subscribeSlot(slot: ExtensionSlotName, cb: () => void): () => void {
  let set = slotListeners.get(slot);
  if (!set) {
    set = new Set();
    slotListeners.set(slot, set);
  }
  set.add(cb);
  return () => {
    const cur = slotListeners.get(slot);
    if (!cur) return;
    cur.delete(cb);
    if (cur.size === 0) slotListeners.delete(slot);
  };
}

/** Subscribes to changes across all plugin slots (`useSyncExternalStore`-compatible). */
export function subscribeSlots(cb: () => void): () => void {
  allListeners.add(cb);
  return () => {
    allListeners.delete(cb);
  };
}

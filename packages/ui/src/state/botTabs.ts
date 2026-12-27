import type { AccessMode, BotAvatarColor, BotAvatarIcon, BotState } from "@octo/agent-client";
import type { LucideIcon } from "lucide-react";
import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { GlyphState } from "../lib/stateGlyph";
import { sessionTriageOf } from "../lib/triage";
import type { BotTabSection } from "./workspace/layout";

export type BotTabEntry = {
  id: string;
  name: string;
  state: BotState;
  glyph: GlyphState;
  visible: boolean;
  model: string;
  accessMode: AccessMode;
  sessionId: string;
  avatarIcon: BotAvatarIcon;
  avatarColor: BotAvatarColor;
};

export type BotSectionMeta = { label: string; icon: LucideIcon; purpose: string };
type BotAvatarRenderer = (props: { icon: BotAvatarIcon; color: BotAvatarColor; size?: number; glyph?: GlyphState | null }) => ReactNode;
type BotUpdater = (botId: string, patch: { model?: string; access_mode?: AccessMode }) => Promise<unknown>;

let bots = new Map<string, BotTabEntry>();
let bySession = new Map<string, BotTabEntry>();
let rev = 0;
let structureRev = 0;
let updater: BotUpdater | null = null;
let avatarRenderer: BotAvatarRenderer | null = null;
let sectionMeta: Record<BotTabSection, BotSectionMeta> | null = null;

const subs = new Set<() => void>();
const structureSubs = new Set<() => void>();
const hasSubs = new Set<() => void>();

const subscribe = (cb: () => void) => {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
};
const subscribeStructure = (cb: () => void) => {
  structureSubs.add(cb);
  return () => {
    structureSubs.delete(cb);
  };
};
const subscribeHas = (cb: () => void) => {
  hasSubs.add(cb);
  return () => {
    hasSubs.delete(cb);
  };
};
const noopSubscribe = () => () => {};

function sameEntry(a: BotTabEntry, b: BotTabEntry): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.state === b.state &&
    a.glyph === b.glyph &&
    a.visible === b.visible &&
    a.model === b.model &&
    a.accessMode === b.accessMode &&
    a.sessionId === b.sessionId &&
    a.avatarIcon === b.avatarIcon &&
    a.avatarColor === b.avatarColor
  );
}

export const registerBotUpdater = (fn: BotUpdater | null) => {
  updater = fn;
};

export const registerBotAvatarRenderer = (fn: BotAvatarRenderer | null) => {
  if (avatarRenderer === fn) return;
  avatarRenderer = fn;
  rev += 1;
  subs.forEach((cb) => cb());
};

export const renderBotAvatar = (props: { icon: BotAvatarIcon; color: BotAvatarColor; size?: number; glyph?: GlyphState | null }): ReactNode =>
  avatarRenderer ? avatarRenderer(props) : null;

export const registerBotSectionMeta = (meta: Record<BotTabSection, BotSectionMeta>) => {
  if (sectionMeta === meta) return;
  sectionMeta = meta;
  rev += 1;
  subs.forEach((cb) => cb());
};

export const getBotSectionMeta = (section: BotTabSection): BotSectionMeta | null => (sectionMeta ? sectionMeta[section] : null);

export const updateBotFromTab = (botId: string, patch: { model?: string; access_mode?: AccessMode }) => (updater ? updater(botId, patch) : Promise.resolve());

export const getBotTabState = (botId: string) => bots.get(botId);
export const hasBotTabs = () => bots.size > 0;
export const findBotTabBySession = (sessionId: string): BotTabEntry | undefined => bySession.get(sessionId);

export function replaceBotTabStates(next: Map<string, BotTabEntry>): void {
  const prev = bots;
  const prevHas = prev.size > 0;
  let metaChanged = prev.size !== next.size;
  let structureChanged = prev.size !== next.size;
  const stable = new Map<string, BotTabEntry>();
  const nextBySession = new Map<string, BotTabEntry>();

  for (const [id, entry] of next) {
    const old = prev.get(id);
    if (!old) {
      structureChanged = true;
      metaChanged = true;
      stable.set(id, entry);
      if (entry.sessionId) nextBySession.set(entry.sessionId, entry);
      continue;
    }
    if (old.visible !== entry.visible || old.sessionId !== entry.sessionId) {
      structureChanged = true;
    }
    if (sameEntry(old, entry)) {
      stable.set(id, old);
      if (old.sessionId) nextBySession.set(old.sessionId, old);
    } else {
      metaChanged = true;
      stable.set(id, entry);
      if (entry.sessionId) nextBySession.set(entry.sessionId, entry);
    }
  }

  if (!metaChanged && !structureChanged) return;
  bots = stable;
  bySession = nextBySession;
  rev += 1;
  if (structureChanged) structureRev += 1;
  const nextHas = bots.size > 0;
  if (prevHas !== nextHas) hasSubs.forEach((fn) => fn());
  if (structureChanged) structureSubs.forEach((fn) => fn());
  subs.forEach((fn) => fn());
}

export const useBotTabsRevision = (enabled = true) => useSyncExternalStore(enabled ? subscribe : noopSubscribe, () => (enabled ? rev : 0));

export const useBotTabsStructureRevision = (enabled = true) =>
  useSyncExternalStore(enabled ? subscribeStructure : noopSubscribe, () => (enabled ? structureRev : 0));

export const useHasBotTabs = (enabled = true) => useSyncExternalStore(enabled ? subscribeHas : noopSubscribe, () => (enabled ? bots.size > 0 : false));

export function useBotTabBySession(sessionId: string | null): BotTabEntry | undefined {
  const get = useCallback(() => (sessionId ? bySession.get(sessionId) : undefined), [sessionId]);
  return useSyncExternalStore(sessionId ? subscribe : noopSubscribe, get);
}

let needing: { rev: number; list: readonly BotTabEntry[] } = { rev: -1, list: [] };
function botsNeedingYou(): readonly BotTabEntry[] {
  if (needing.rev !== rev)
    needing = {
      rev,
      list: [...bots.values()].filter((b) => b.visible && sessionTriageOf({ state: b.state, needs_you: b.glyph === "needs" }, false, false) === "needs"),
    };
  return needing.list;
}

/** The visible bots that need the person (a waiting request, a failed run): Home's and the status bar's "Needs you". */
export const useBotsNeedingYou = () => useSyncExternalStore(subscribe, botsNeedingYou);

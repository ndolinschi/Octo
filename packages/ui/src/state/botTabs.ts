import type { AccessMode, BotState } from "@octo/agent-client";
import { useSyncExternalStore } from "react";
import type { GlyphState } from "../lib/stateGlyph";

export type BotTabEntry = {
  id: string;
  name: string;
  state: BotState;
  glyph: GlyphState;
  visible: boolean;
  model: string;
  accessMode: AccessMode;
  sessionId: string;
};

type BotUpdater = (botId: string, patch: { model?: string; access_mode?: AccessMode }) => Promise<unknown>;

let bots = new Map<string, BotTabEntry>();
let rev = 0;
let updater: BotUpdater | null = null;
const subs = new Set<() => void>();
const subscribe = (cb: () => void) => {
  subs.add(cb);
  return () => {
    subs.delete(cb);
  };
};

export const registerBotUpdater = (fn: BotUpdater | null) => {
  updater = fn;
};

export const updateBotFromTab = (botId: string, patch: { model?: string; access_mode?: AccessMode }) => (updater ? updater(botId, patch) : Promise.resolve());

export const getBotTabState = (botId: string) => bots.get(botId);
export const hasBotTabs = () => bots.size > 0;
export function findBotTabBySession(sessionId: string): BotTabEntry | undefined {
  for (const e of bots.values()) if (e.sessionId === sessionId) return e;
  return undefined;
}
export function replaceBotTabStates(next: Map<string, BotTabEntry>): void {
  bots = next;
  rev += 1;
  subs.forEach((fn) => fn());
}
export const useBotTabsRevision = () => useSyncExternalStore(subscribe, () => rev);

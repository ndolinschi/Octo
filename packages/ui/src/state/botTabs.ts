import type { Bot, BotState } from "@octo/agent-client";
import { useSyncExternalStore } from "react";

export type BotTabEntry = {
  id: string;
  name: string;
  state: BotState;
  needsYou: boolean;
  role: Bot["role"];
  sessionId: string;
  hostProjectId: string;
};

const bots = new Map<string, BotTabEntry>();
let rev = 0;
const subs = new Set<() => void>();

function bump(): void {
  rev += 1;
  subs.forEach((fn) => fn());
}

/** Cached metadata for a `bot:<botId>` tab (written by `BotsProvider`). */
export function getBotTabState(botId: string): BotTabEntry | undefined {
  return bots.get(botId);
}

/** Returns the cached bot tab entry for a given host session id, if any. */
export function findBotTabBySession(sessionId: string): BotTabEntry | undefined {
  for (const entry of bots.values()) {
    if (entry.sessionId === sessionId) return entry;
  }
  return undefined;
}

/** Syncs the full list of bots into the lightweight synchronous tab-metadata cache. */
export function syncBotTabStates(list: readonly Bot[]): void {
  let changed = list.length !== bots.size;
  const seen = new Set<string>();
  for (const b of list) {
    seen.add(b.id);
    const prev = bots.get(b.id);
    if (
      prev?.name !== b.name ||
      prev.state !== b.state ||
      prev.needsYou !== b.needs_you ||
      prev.role !== b.role ||
      prev.sessionId !== b.session_id ||
      prev.hostProjectId !== b.host_project_id
    ) {
      bots.set(b.id, {
        id: b.id,
        name: b.name,
        state: b.state,
        needsYou: b.needs_you,
        role: b.role,
        sessionId: b.session_id,
        hostProjectId: b.host_project_id,
      });
      changed = true;
    }
  }
  for (const key of bots.keys()) {
    if (!seen.has(key)) {
      bots.delete(key);
      changed = true;
    }
  }
  if (changed) bump();
}

export function useBotTabsRevision(): number {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
    () => rev,
  );
}

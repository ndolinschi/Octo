import { retryDelay, type GlobalSession, type ProjectSummary } from "@octo/agent-client";
import { withDeadline } from "../lib/deadline";
import { useEffect, useMemo, useState } from "react";
import { useAppBridge } from "./app";
import { useActivity, useSessionsVersion, type ActivityStore } from "./activity";

/** The shared `listAllSessions` state per activity store (sidebar, Home, palette), notifying every mounted caller. */
type StoreEntry = {
  initialized: boolean;
  fetchedRound: number;
  fetchedStamps: Map<string, string>;
  promise: Promise<GlobalSession[]> | null;
  value?: GlobalSession[];
  failed: number;
  retryTimer: number | null;
  listeners: Set<() => void>;
};

const reads = new WeakMap<ActivityStore, StoreEntry>();

function getEntry(store: ActivityStore): StoreEntry {
  let entry = reads.get(store);
  if (!entry) {
    entry = { initialized: false, fetchedRound: -1, fetchedStamps: new Map(), promise: null, failed: 0, retryTimer: null, listeners: new Set() };
    reads.set(store, entry);
  }
  return entry;
}

function notify(entry: StoreEntry): void {
  for (const listener of entry.listeners) listener();
}

export type SessionIndex = {
  /** Each project's main sessions (the open project's live from its stream), by project id. */
  byProject: ReadonlyMap<string, readonly GlobalSession[]>;
  /** Every project's main sessions, newest activity first. */
  all: readonly GlobalSession[];
  /** The list has been read once (until then the tree shows its projects only). */
  loaded: boolean;
};

const byActivity = (a: GlobalSession, b: GlobalSession) =>
  a.last_activity_at < b.last_activity_at ? 1 : a.last_activity_at > b.last_activity_at ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function needsRefresh(entry: StoreEntry, store: ActivityStore, projects: readonly ProjectSummary[]): boolean {
  if (!entry.initialized || entry.fetchedRound !== store.sessionsRound) return true;
  let nonLiveCount = 0;
  for (const p of projects) {
    if (store.liveSessions(p.id) !== undefined) continue;
    nonLiveCount += 1;
    if (entry.fetchedStamps.get(p.id) !== p.updated_at) return true;
  }
  // Check if a project was removed or switched out of live status while its stamp was absent/stale.
  for (const id of entry.fetchedStamps.keys()) {
    const p = projects.find((x) => x.id === id);
    if (!p) return true;
  }
  if (nonLiveCount > 0 && entry.fetchedStamps.size === 0) return true;
  return false;
}

/**
 * Parallel sessions (decision 96): the sessions the sidebar, Home and the palette list. Rows of projects that are not open
 * come from `listAllSessions` (re-read when a non-live project's `updated_at` moves, as `useOrchestrators` does with agents); the
 * open project's rows are its live list (`setLiveSessions`), so turns finishing in the active project do not refetch the global list.
 */
export function useSessionIndex(projects: readonly ProjectSummary[] | null): SessionIndex {
  const bridge = useAppBridge();
  const store = useActivity();
  const version = useSessionsVersion(store);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const entry = getEntry(store);
    const onUpdate = () => setTick((n) => n + 1);
    entry.listeners.add(onUpdate);
    return () => {
      entry.listeners.delete(onUpdate);
      if (entry.listeners.size === 0 && entry.retryTimer !== null) {
        window.clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
        entry.initialized = false;
      }
    };
  }, [store]);

  useEffect(() => {
    if (projects === null) return;
    const entry = getEntry(store);
    if (!needsRefresh(entry, store, projects)) return;
    if (entry.retryTimer !== null) {
      window.clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
    const round = store.sessionsRound;
    const stamps = new Map<string, string>();
    for (const p of projects) stamps.set(p.id, p.updated_at);
    entry.initialized = true;
    entry.fetchedRound = round;
    entry.fetchedStamps = stamps;
    const promise = store.limit(() => withDeadline(bridge.listAllSessions({ kind: "main", limit: 200 })));
    entry.promise = promise;
    promise.then(
      (v) => {
        if (entry.promise !== promise) return;
        entry.promise = null;
        entry.value = v;
        entry.failed = 0;
        notify(entry);
      },
      // A list that cannot be read keeps the last one, and is read again after a while (or at the next change of a project).
      () => {
        if (entry.promise !== promise) return;
        entry.promise = null;
        entry.failed += 1;
        notify(entry);
        if (entry.listeners.size === 0) return;
        entry.retryTimer = window.setTimeout(() => {
          entry.retryTimer = null;
          if (entry.listeners.size === 0) return;
          if (entry.fetchedRound === round) {
            entry.initialized = false;
            notify(entry);
          }
        }, retryDelay(entry.failed));
      },
    );
  }, [store, bridge, projects, version, tick]);

  const entry = reads.get(store);
  const read = entry?.value;
  const failed = entry?.failed ?? 0;
  return useMemo(() => {
    void version;
    const names = new Map((projects ?? []).map((p) => [p.id, p.name]));
    const byProject = new Map<string, GlobalSession[]>();
    for (const s of read ?? []) {
      if (!names.has(s.project_id)) continue;
      let list = byProject.get(s.project_id);
      if (!list) byProject.set(s.project_id, (list = []));
      list.push(s);
    }
    for (const [id, name] of names) {
      const live = store.liveSessions(id);
      if (live)
        byProject.set(
          id,
          live.filter((s) => s.kind === "main").map((s) => ({ ...s, project_id: id, project_name: name })),
        );
    }
    const all = [...byProject.values()].flat().sort(byActivity);
    return { byProject, all, loaded: read !== undefined || failed > 0 };
  }, [store, version, projects, read, failed]);
}

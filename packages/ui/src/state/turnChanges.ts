import { bridgeScope, type Bridge, type TurnChanges } from "@octo/agent-client";

/*
 * The project's (or session's) recorded changes by turn (`listChanges`), read once and shared by every turn's
 * "N files changed" line (`chat/TurnChanges`) and `PendingChangesBar`, read again when a change is recorded.
 * Here, not in the chat chunk, so a project switched to is read with them before it is shown (decision 99, `projectPreload`).
 */

const MAX_PROJECTS_PER_BRIDGE = 64;
const MAX_SESSIONS_PER_PROJECT = 32;

/** `reader`: the project view that last asked; a new one (the project shown again) reads again, showing what it had meanwhile. */
export type TurnChangesEntry = {
  data: TurnChanges[] | null;
  loading: Promise<void> | null;
  stale: boolean;
  reader: object | null;
  listeners: Set<() => void>;
};

const entries = new WeakMap<object, Map<string, Map<string, TurnChangesEntry>>>();

function isIdle(entry: TurnChangesEntry): boolean {
  return entry.listeners.size === 0 && entry.loading === null;
}

function pruneIdleSessions(bySession: Map<string, TurnChangesEntry>, limit: number): void {
  if (bySession.size < limit) return;
  for (const [sid, entry] of bySession) {
    if (isIdle(entry)) {
      bySession.delete(sid);
      if (bySession.size < limit) return;
    }
  }
}

function pruneIdleProjects(byProject: Map<string, Map<string, TurnChangesEntry>>, limit: number): void {
  if (byProject.size < limit) return;
  for (const [pid, bySession] of byProject) {
    let allIdle = true;
    for (const entry of bySession.values()) {
      if (!isIdle(entry)) {
        allIdle = false;
        break;
      }
    }
    if (allIdle) {
      byProject.delete(pid);
      if (byProject.size < limit) return;
    }
  }
}

export function turnChangesEntry(bridge: Bridge, projectId: string): TurnChangesEntry {
  // Keyed by the underlying bridge + projectId + sessionId so two `sessionBridge` wrappers for the same session
  // (e.g. `ProjectPreload` and `SessionScope`) share one entry, while different sessions stay isolated.
  const scope = bridgeScope(bridge);
  const base = scope?.base ?? bridge;
  const sessionKey = scope?.sessionId ?? "";
  const key = base.listChanges ?? base;
  let byProject = entries.get(key);
  if (!byProject) {
    byProject = new Map();
    entries.set(key, byProject);
  }
  let bySession = byProject.get(projectId);
  if (!bySession) {
    pruneIdleProjects(byProject, MAX_PROJECTS_PER_BRIDGE);
    bySession = new Map();
    byProject.set(projectId, bySession);
  }
  let e = bySession.get(sessionKey);
  if (!e) {
    pruneIdleSessions(bySession, MAX_SESSIONS_PER_PROJECT);
    e = { data: null, loading: null, stale: true, reader: null, listeners: new Set() };
    bySession.set(sessionKey, e);
  }
  return e;
}

/** Subscribes a `useSyncExternalStore` listener to a turn-changes entry. */
export function subscribeTurnChanges(entry: TurnChangesEntry, listener: () => void): () => void {
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

/** Marks an entry stale and loads the latest turn changes, coalescing with any read already in flight. */
export function refreshTurnChanges(bridge: Bridge, projectId: string, entry = turnChangesEntry(bridge, projectId)): Promise<void> {
  entry.stale = true;
  return loadTurnChanges(bridge, projectId, entry);
}

function finishLoad(bridge: Bridge, projectId: string, e: TurnChangesEntry, data: TurnChanges[] | null): Promise<void> | void {
  const needsReload = e.stale;
  e.loading = null;
  if (data !== null) {
    e.data = data;
    for (const l of [...e.listeners]) l();
  } else {
    // Keep previously loaded data on transient failure, but leave the entry stale so a later load retries.
    e.stale = true;
  }
  // A change or new reader arrived while reading: chain one follow-up read so waiters observe the latest snapshot.
  if (needsReload) return loadTurnChanges(bridge, projectId, e);
}

/** Reads the list when it is stale (or `reader` is new); resolves when the read in flight (if any) is done. */
export function loadTurnChanges(bridge: Bridge, projectId: string, e = turnChangesEntry(bridge, projectId), reader?: object): Promise<void> {
  if (reader !== undefined && e.reader !== reader) {
    e.reader = reader;
    e.stale = true;
  }
  if (e.loading) return e.loading;
  if (!e.stale || !bridge.listChanges) return Promise.resolve();
  e.stale = false;
  const loading: Promise<void> = bridge.listChanges(projectId).then(
    (data) => finishLoad(bridge, projectId, e, data),
    () => finishLoad(bridge, projectId, e, null),
  );
  e.loading = loading;
  return loading;
}

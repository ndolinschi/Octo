import { bridgeScope, eventInSession, type Bridge, type BridgeEvent, type FileChangeSummary, type TurnChanges } from "@octo/agent-client";

/*
 * The project's (or session's) recorded changes by turn (`listChanges`), read once and shared by every turn's
 * "N files changed" line (`chat/TurnChanges`) and `ProjectStatus`, read again when a change is recorded.
 * Here, not in the chat chunk, so a project switched to is read with them before it is shown (decision 99, `projectPreload`).
 */

const MAX_PROJECTS_PER_BRIDGE = 64;
const MAX_SESSIONS_PER_PROJECT = 32;

type EventBinding = {
  refs: number;
  source: object;
  sessionKey: string;
  unsub: () => void;
};

/** `reader`: the project view that last asked; a new one (the project shown again) reads again, showing what it had meanwhile. */
export type TurnChangesEntry = {
  data: TurnChanges[] | null;
  loading: Promise<void> | null;
  stale: boolean;
  reader: object | null;
  listeners: Set<() => void>;
  sessionKey?: string;
  eventBinding?: EventBinding | null;
};

const entries = new WeakMap<object, Map<string, Map<string, TurnChangesEntry>>>();

function isIdle(entry: TurnChangesEntry): boolean {
  return entry.listeners.size === 0 && entry.loading === null && (entry.eventBinding?.refs ?? 0) === 0;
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
    e = { data: null, loading: null, stale: true, reader: null, listeners: new Set(), sessionKey, eventBinding: null };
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

/** Looks up one turn's changes in `data` (used as a per-turn selector in `useSyncExternalStore`). */
export function findTurnChanges(data: readonly TurnChanges[] | null, turnId: number): TurnChanges | null {
  if (!data) return null;
  for (const t of data) {
    if (t.turn_id === turnId) return t;
  }
  return null;
}

function sameFileSummary(a: FileChangeSummary, b: FileChangeSummary): boolean {
  if (
    a.turn_id !== b.turn_id ||
    a.folder !== b.folder ||
    a.path !== b.path ||
    a.kind !== b.kind ||
    a.added !== b.added ||
    a.removed !== b.removed ||
    a.created_at !== b.created_at ||
    a.note !== b.note ||
    a.source !== b.source ||
    a.change_ids.length !== b.change_ids.length ||
    a.agent_ids.length !== b.agent_ids.length
  )
    return false;
  for (let i = 0; i < a.change_ids.length; i++) if (a.change_ids[i] !== b.change_ids[i]) return false;
  for (let i = 0; i < a.agent_ids.length; i++) if (a.agent_ids[i] !== b.agent_ids[i]) return false;
  return true;
}

function sameTurnChanges(a: TurnChanges, b: TurnChanges): boolean {
  if (a.turn_id !== b.turn_id || a.session_id !== b.session_id || a.added !== b.added || a.removed !== b.removed || a.files.length !== b.files.length)
    return false;
  for (let i = 0; i < a.files.length; i++) {
    const fa = a.files[i];
    const fb = b.files[i];
    if (!fa || !fb || !sameFileSummary(fa, fb)) return false;
  }
  return true;
}

/** Preserves referential identity of unchanged turns across reloads so per-turn selectors do not re-render unaffected turns. */
function reconcileTurns(prev: TurnChanges[] | null, next: TurnChanges[]): TurnChanges[] {
  if (!prev || prev.length === 0) return next;
  const byTurn = new Map<number, TurnChanges>();
  for (const t of prev) byTurn.set(t.turn_id, t);
  let allSame = prev.length === next.length;
  const out = next.map((t, i) => {
    const old = byTurn.get(t.turn_id);
    if (old && sameTurnChanges(old, t)) {
      if (allSame && prev[i] !== old) allSame = false;
      return old;
    }
    allSame = false;
    return t;
  });
  return allSame ? prev : out;
}

/**
 * Attaches a single shared `change.recorded` listener to `onEvent` per `TurnChangesEntry` (ref-counted across
 * `ProjectStatus` and all mounted `<TurnChanges>` for that project/session) so N turns never issue duplicate fetches.
 */
export function bindTurnChangesEvents(
  entry: TurnChangesEntry,
  bridge: Bridge,
  projectId: string,
  onEvent: (listener: (event: BridgeEvent) => void) => () => void,
): () => void {
  const sessionKey = entry.sessionKey ?? bridgeScope(bridge)?.sessionId ?? "";
  let binding = entry.eventBinding;
  if (!binding) {
    const unsub = onEvent((ev) => {
      if (ev.type !== "change.recorded") return;
      if (sessionKey && !eventInSession(ev, sessionKey)) return;
      void refreshTurnChanges(bridge, projectId, entry);
    });
    binding = { refs: 0, source: onEvent, sessionKey, unsub };
    entry.eventBinding = binding;
  }
  binding.refs += 1;
  return () => {
    binding.refs -= 1;
    if (binding.refs <= 0) {
      binding.unsub();
      if (entry.eventBinding === binding) entry.eventBinding = null;
    }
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
    e.data = reconcileTurns(e.data, data);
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

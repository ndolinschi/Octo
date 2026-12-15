import type { RunsState } from "./commands/runs";

/**
 * The project's own command runs (decision 68) in an external store, one per project (bounded LRU of 8),
 * splitting metadata subscriptions (`order`, `run`, `clipped`) from per-run output subscriptions so streaming
 * `command.output` chunks only re-render the visible output viewer for that run.
 */
export type RunsStore = {
  get(): RunsState;
  getMeta(): RunsState;
  getOutput(runId: string): string;
  subscribe(cb: () => void): () => void;
  subscribeMeta(cb: () => void): () => void;
  subscribeOutput(runId: string, cb: () => void): () => void;
  update(fn: (s: RunsState) => RunsState): void;
  /** True when any command is running or subscribers are currently attached (prevents LRU eviction while active). */
  isActive(): boolean;
};

const EMPTY: RunsState = { byId: {}, order: [] };
export const MAX_PROJECTS = 8;

function diffRunsState(prev: RunsState, next: RunsState): { metaChanged: boolean; changedRuns: string[] } {
  const changedRuns: string[] = [];
  let metaChanged = prev.order !== next.order;
  if (!metaChanged && prev.order.length !== next.order.length) metaChanged = true;
  for (const id of next.order) {
    const p = prev.byId[id];
    const n = next.byId[id];
    if (p === n) continue;
    changedRuns.push(id);
    if (!p || !n || p.run !== n.run || p.clipped !== n.clipped) metaChanged = true;
  }
  for (const id of prev.order) {
    if (!(id in next.byId)) {
      metaChanged = true;
      changedRuns.push(id);
    }
  }
  return { metaChanged, changedRuns };
}

function createRunsStore(): RunsStore {
  let state = EMPTY;
  let metaState = EMPTY;
  const listeners = new Set<() => void>();
  const metaListeners = new Set<() => void>();
  const outputListeners = new Map<string, Set<() => void>>();

  return {
    get: () => state,
    getMeta: () => metaState,
    getOutput: (runId) => state.byId[runId]?.output ?? "",
    subscribe: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    subscribeMeta: (cb) => {
      metaListeners.add(cb);
      return () => {
        metaListeners.delete(cb);
      };
    },
    subscribeOutput: (runId, cb) => {
      let set = outputListeners.get(runId);
      if (!set) outputListeners.set(runId, (set = new Set()));
      set.add(cb);
      return () => {
        const cur = outputListeners.get(runId);
        if (!cur) return;
        cur.delete(cb);
        if (cur.size === 0) outputListeners.delete(runId);
      };
    },
    update: (fn) => {
      const next = fn(state);
      if (next === state) return;
      const prev = state;
      state = next;
      const { metaChanged, changedRuns } = diffRunsState(prev, next);
      if (metaChanged) {
        metaState = next;
        for (const cb of [...metaListeners]) cb();
      }
      for (const runId of changedRuns) {
        const set = outputListeners.get(runId);
        if (set) for (const cb of [...set]) cb();
      }
      for (const cb of [...listeners]) cb();
    },
    isActive: () => {
      if (listeners.size > 0 || metaListeners.size > 0 || outputListeners.size > 0) return true;
      for (const id of state.order) {
        if (state.byId[id]?.run.status === "running") return true;
      }
      return false;
    },
  };
}

const stores = new Map<string, RunsStore>();

function evictOldestIdle(): void {
  for (const [id, store] of stores) {
    if (!store.isActive()) {
      stores.delete(id);
      return;
    }
  }
  // If all cached projects somehow had active markers, evict the oldest without a running command.
  for (const [id, store] of stores) {
    const s = store.get();
    const running = s.order.some((rid) => s.byId[rid]?.run.status === "running");
    if (!running) {
      stores.delete(id);
      return;
    }
  }
  const oldest = stores.keys().next().value;
  if (oldest !== undefined) stores.delete(oldest);
}

/** The store of a project (LRU-capped at `MAX_PROJECTS` to avoid unbounded output retention across switches). */
export function runsStoreFor(projectId: string): RunsStore {
  let store = stores.get(projectId);
  if (store) {
    stores.delete(projectId);
    stores.set(projectId, store);
    return store;
  }
  if (stores.size >= MAX_PROJECTS) evictOldestIdle();
  store = createRunsStore();
  stores.set(projectId, store);
  return store;
}

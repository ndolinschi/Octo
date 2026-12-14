import { useCallback, useSyncExternalStore } from "react";
import type { RunsState } from "../lib/commands/runs";
import { runsStoreFor, type RunsStore } from "../lib/projectRunsStore";
import { useProject } from "./project";

export type { RunsStore };

const NOOP_UNSUB = () => undefined;
const NOOP_SUBSCRIBE = () => NOOP_UNSUB;

/** The open project's run store (decision 68). */
export function useRunsStore(): RunsStore {
  return runsStoreFor(useProject().projectId);
}

/** A derived value of the runs. `select` must return a primitive (a count, a name): the component re-renders only when it changes. */
export function useRunsSelector<T extends string | number | boolean | null>(select: (s: RunsState) => T): T {
  const store = useRunsStore();
  return useSyncExternalStore(store.subscribe, () => select(store.get()));
}

/** A derived value of run metadata (`order`, `run`, `clipped`) that never notifies on `command.output` chunks. */
export function useRunsMetaSelector<T extends string | number | boolean | null>(select: (s: RunsState) => T): T {
  const store = useRunsStore();
  return useSyncExternalStore(store.subscribeMeta, () => select(store.getMeta()));
}

/** The project's runs as they are now; re-renders on every change (output chunks included), so read it where that is cheap. */
export function useProjectRunsState(): RunsState {
  const store = useRunsStore();
  return useSyncExternalStore(store.subscribe, store.get);
}

/** Run metadata snapshot (`order`, `run`, `clipped`): ignores `command.output` chunks so lists never re-render while streaming. */
export function useProjectRunsMetaState(): RunsState {
  const store = useRunsStore();
  return useSyncExternalStore(store.subscribeMeta, store.getMeta);
}

/** Live output string for a single command run id, updating only when that run receives output or updates. */
export function useRunOutput(runId: string | null): string {
  const store = useRunsStore();
  const subscribe = useCallback((cb: () => void) => (runId ? store.subscribeOutput(runId, cb) : NOOP_SUBSCRIBE()), [store, runId]);
  return useSyncExternalStore(subscribe, () => (runId ? store.getOutput(runId) : ""));
}

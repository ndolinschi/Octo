import type { BlockedToolCall } from "@octo/agent-client";
import { type ReactNode, useEffect, useMemo, useSyncExternalStore } from "react";
import { parseBlockedToolCall, prependBlockedDeduped } from "../lib/toolGuard/parse";
import { useApp } from "./app";
import { subscribePluginBusEvents } from "./pluginRuntimeBus";
type Scope = { projectId: string; sessionId: string | null };

type Store = {
  scope: Scope;
  items: BlockedToolCall[];
  loaded: boolean;
  listeners: Set<() => void>;
};

const emptyStore = (scope: Scope): Store => ({ scope, items: [], loaded: false, listeners: new Set() });

let store: Store = emptyStore({ projectId: "", sessionId: null });

function notify(s: Store) {
  for (const l of s.listeners) l();
}

function setStore(next: Store) {
  store = next;
  notify(next);
}

function matchesScope(row: BlockedToolCall, scope: Scope): boolean {
  if (scope.projectId && row.projectId && row.projectId !== scope.projectId) return false;
  if (scope.sessionId && row.sessionId && row.sessionId !== scope.sessionId) return false;
  return true;
}

export function ToolGuardProvider(props: { projectId: string; sessionId: string | null; children: ReactNode }) {
  const { bridge, health } = useApp();
  const scope = useMemo<Scope>(() => ({ projectId: props.projectId, sessionId: props.sessionId }), [props.projectId, props.sessionId]);

  useEffect(() => {
    setStore(emptyStore(scope));
    if (health !== "online" || !bridge.toolGuard?.listBlocked) {
      setStore({ ...store, scope, loaded: true });
      return;
    }
    let alive = true;
    void bridge.toolGuard
      .listBlocked({ projectId: scope.projectId, ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), limit: 100 })
      .then((res) => {
        if (!alive) return;
        setStore({ scope, items: res.items, loaded: true, listeners: store.listeners });
      })
      .catch(() => {
        if (!alive) return;
        setStore({ scope, items: [], loaded: true, listeners: store.listeners });
      });
    return () => {
      alive = false;
    };
  }, [bridge, health, scope]);

  useEffect(() => {
    return subscribePluginBusEvents((env) => {
      if (env.type !== "harness.tool.blocked") return;
      const row = parseBlockedToolCall(env.payload);
      if (!row || !matchesScope(row, scope)) return;
      const withProject = row.projectId ? row : { ...row, projectId: scope.projectId };
      setStore({ ...store, items: prependBlockedDeduped(store.items, withProject) });
    });
  }, [scope]);

  return props.children;
}

function subscribe(listener: () => void) {
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

function getSnapshot() {
  return store;
}

export function useToolGuardBlocked(): { items: readonly BlockedToolCall[]; loaded: boolean; count: number } {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => ({ items: snap.items, loaded: snap.loaded, count: snap.items.length }), [snap.items, snap.loaded]);
}

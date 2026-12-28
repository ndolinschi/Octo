import type { BlockedToolCall } from "@octo/agent-client";
import { type ReactNode, useEffect, useMemo, useSyncExternalStore } from "react";
import { matchesBlockedScope, mergeBlockedDeduped, parseBlockedList, parseBlockedToolCall, prependBlockedDeduped } from "../lib/toolGuard/parse";
import { useApp } from "./app";
import { subscribePluginBusEvents, subscribePluginBusReconnect } from "./pluginRuntimeBus";

type Scope = { projectId: string; sessionId: string | null };

type Store = {
  scope: Scope;
  items: BlockedToolCall[];
  loaded: boolean;
};

const listeners = new Set<() => void>();

const emptyStore = (scope: Scope): Store => ({ scope, items: [], loaded: false });

let store: Store = emptyStore({ projectId: "", sessionId: null });

function notify() {
  for (const l of listeners) l();
}

function setStore(partial: Partial<Store> & Pick<Store, "scope">) {
  store = { ...store, ...partial };
  notify();
}

export function ToolGuardProvider(props: { projectId: string; sessionId: string | null; children: ReactNode }) {
  const { bridge, health } = useApp();
  const scope = useMemo<Scope>(() => ({ projectId: props.projectId, sessionId: props.sessionId }), [props.projectId, props.sessionId]);

  useEffect(() => {
    setStore(emptyStore(scope));
    const listBlocked = bridge.toolGuard?.listBlocked;
    if (health !== "online" || !listBlocked) {
      setStore({ scope, loaded: true });
      return;
    }
    let alive = true;
    const fetchList = () => {
      void listBlocked({ projectId: scope.projectId, ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), limit: 100 })
        .then((res) => {
          if (!alive) return;
          setStore({ scope, items: mergeBlockedDeduped(store.items, parseBlockedList(res.items)), loaded: true });
        })
        .catch(() => {
          if (!alive) return;
          setStore({ scope, items: mergeBlockedDeduped(store.items, []), loaded: true });
        });
    };
    fetchList();
    const unsubReconnect = subscribePluginBusReconnect(() => {
      if (alive) fetchList();
    });
    return () => {
      alive = false;
      unsubReconnect();
    };
  }, [bridge, health, scope]);

  useEffect(() => {
    return subscribePluginBusEvents((env) => {
      if (env.type !== "harness.tool.blocked") return;
      const row = parseBlockedToolCall(env.payload);
      if (!row) return;
      const withProject = row.projectId?.trim() ? row : { ...row, projectId: scope.projectId };
      if (!matchesBlockedScope(withProject, scope)) return;
      setStore({ scope, items: prependBlockedDeduped(store.items, withProject) });
    });
  }, [scope]);

  return props.children;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return store;
}

export function useToolGuardBlocked(): { items: readonly BlockedToolCall[]; loaded: boolean; count: number } {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => ({ items: snap.items, loaded: snap.loaded, count: snap.items.length }), [snap.items, snap.loaded]);
}

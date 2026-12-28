import {
  abortingReads,
  createHttpBridge,
  type Bridge,
  type EventSourceCtor,
  type EventSourceLike,
  type FetchLike,
  type HttpBridgeOptions,
} from "@octo/agent-client";
import { createMultiHostBridge, disambiguateHostNames, hostIdOfProject, type MultiHostEntry } from "@octo/agent-client/multiHost";
import { hydratePrefs, OctoApp, onPrefWrite, snapshotPrefs, type ConnectedComputer } from "@octo/ui";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DEMO_HOSTS } from "./demo/parallelDemoConstants";
import { hostStore } from "./hosts/hostStore";
import type { ComputerConnectionStatus, DiscoveredHost, HostProfile, TransportKind } from "./hosts/types";
import { buildIosHostCapabilities } from "./native/capabilities";
import { subscribeAppLifecycle } from "./native/lifecycle";
import { localItemsStore, type LocalItemsState } from "./storage/localItems";
import { offlineCache, type CacheStats } from "./storage/offlineCache";
import { createPrefMirror, defaultPrefMirrorAdapter, hydrateNativePrefs } from "./storage/prefMirror";
import { createCachingBridge, type OfflineSnapshotBanner } from "./transport/cachingBridge";
import { resolveEndpoint } from "./transport/connection";
import { createNativeSseEventSource, createPollingEventSource } from "./transport/nativeEventSource";
import { createNativeFetch } from "./transport/nativeFetch";

const LocalDrawer = lazy(() => import("@octo/ui/local").then((m) => ({ default: m.LocalDrawer })));

const OFFLINE_EVENT_SOURCE: EventSourceCtor = class implements EventSourceLike {
  readonly readyState = 2;
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  addEventListener() {
    // Offline cache mode emits no live events.
  }
  close() {
    // Nothing to close.
  }
};

export type ConnectedTarget = {
  host: HostProfile;
  baseUrl: string;
  transport: TransportKind;
  token: string;
  offlineOnly: boolean;
  status: ComputerConnectionStatus;
  error?: string;
};

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn();
  };
}

function targetBridgeKey(t: ConnectedTarget): string {
  return `${t.baseUrl}|${t.transport}|${t.token}|${t.offlineOnly ? 1 : 0}|${t.host.name}`;
}

function resolveDemoHosts(ids: readonly string[]): HostProfile[] {
  return ids.map((id) => DEMO_HOSTS.find((h) => h.hostId === id)).filter((h): h is HostProfile => h !== undefined);
}

export default function WorkspaceShell({
  demo = false,
  demoHostIds = ["demo_mac_1"],
  targets,
  discoveredHosts,
  localItems,
  localDrawerOpen,
  onOpenLocalDrawer,
  onCloseLocalDrawer,
  onOpenHostSwitcher,
  onHostAuthExpired,
  onTargetUpdated,
  onDisconnectHost,
  onReloadLocalItems,
}: {
  demo?: boolean;
  demoHostIds?: readonly string[];
  targets: readonly ConnectedTarget[];
  discoveredHosts: readonly DiscoveredHost[];
  localItems: LocalItemsState;
  localDrawerOpen: boolean;
  onOpenLocalDrawer(): void;
  onCloseLocalDrawer(): void;
  onOpenHostSwitcher(): void;
  onHostAuthExpired(host: HostProfile, message: string): void;
  onTargetUpdated(next: ConnectedTarget): void;
  onDisconnectHost(hostId: string): void;
  onReloadLocalItems(next: LocalItemsState): void;
}) {
  const [prefsReady, setPrefsReady] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [offlineSnapByHost, setOfflineSnapByHost] = useState<Record<string, OfflineSnapshotBanner | null>>({});
  const [healthByHost, setHealthByHost] = useState<Record<string, "online" | "offline">>({});
  const [onlineProjects, setOnlineProjects] = useState<{ id: string; name: string }[]>([]);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);

  const targetsRef = useRef(targets);
  useEffect(() => {
    targetsRef.current = targets;
  }, [targets]);

  const childPoolRef = useRef(new Map<string, { key: string; bridge: Bridge }>());
  const demoPoolRef = useRef(new Map<string, Bridge>());

  const controller = useMemo(
    () =>
      createMultiHostBridge({
        onHostHealth(hostId, ok) {
          const next: "online" | "offline" = ok ? "online" : "offline";
          setHealthByHost((prev) => (prev[hostId] === next ? prev : { ...prev, [hostId]: next }));
        },
      }),
    // Keep one stable federated bridge identity per mode so unaffected computers keep live SSE streams & state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [demo],
  );

  const syncedEntries = useSyncExternalStore(controller.subscribeHosts, controller.getHosts);
  const hostsReady = syncedEntries.length > 0;

  useEffect(() => {
    return () => {
      controller.dispose();
    };
  }, [controller]);

  // Hydrate durable native prefs before mounting <OctoApp /> so theme/layout/drafts exist on first read.
  useEffect(() => {
    let alive = true;
    void hydrateNativePrefs(defaultPrefMirrorAdapter, hydratePrefs)
      .catch(() => false)
      .finally(() => {
        if (alive) setPrefsReady(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Mirror all subsequent `octo.*` preference writes back to `$APP_DATA/prefs.json`.
  const mirrorRef = useRef<ReturnType<typeof createPrefMirror> | null>(null);
  useEffect(() => {
    if (!prefsReady) return undefined;
    const mirror = createPrefMirror({
      onWrite: onPrefWrite,
      snapshot: snapshotPrefs,
    });
    mirrorRef.current = mirror;
    return () => {
      void mirror.flush();
      mirror.dispose();
      mirrorRef.current = null;
    };
  }, [prefsReady]);

  const reconnectHost = useCallback(
    async (hostId: string): Promise<boolean> => {
      const target = targets.find((t) => t.host.hostId === hostId);
      if (!target || demo) return false;
      try {
        const rawFetch = createNativeFetch({
          onAuthError: () => {
            onHostAuthExpired(target.host, "This iPad was removed or expired on the computer. Pair again to reconnect.");
          },
        });
        const matchingLan = discoveredHosts.filter((d) => !d.hostId || d.hostId === hostId).flatMap((d) => d.urls);
        const resolved = await resolveEndpoint({
          host: target.host,
          discoveredLanUrls: matchingLan,
          token: target.token,
          fetchFn: rawFetch,
        });
        const mergedLanUrls = [
          ...new Set([...(resolved.transport === "lan" ? [resolved.baseUrl] : []), ...(resolved.me.lan_urls ?? []), ...target.host.lanUrls]),
        ].slice(0, 8);
        const mergedTunnelUrl = resolved.me.tunnel_url ?? (resolved.transport === "tunnel" ? resolved.baseUrl : target.host.tunnelUrl);
        const nextHost: HostProfile = {
          ...target.host,
          name: resolved.me.host_name ?? target.host.name,
          lanUrls: mergedLanUrls,
          ...(mergedTunnelUrl !== undefined ? { tunnelUrl: mergedTunnelUrl } : {}),
          lastSeen: new Date().toISOString(),
          lastTransport: resolved.transport,
          readOnly: resolved.me.read_only,
          fullWorkspace: Boolean(resolved.me.full_workspace),
          permissions: resolved.me.permissions,
        };
        await hostStore.saveHost(nextHost);
        const nextTarget: ConnectedTarget = {
          ...target,
          host: nextHost,
          baseUrl: resolved.baseUrl,
          transport: resolved.transport,
          offlineOnly: false,
          status: "online",
        };
        onTargetUpdated(nextTarget);
        setOfflineSnapByHost((prev) => ({ ...prev, [hostId]: null }));
        setHealthByHost((prev) => ({ ...prev, [hostId]: "online" }));
        return true;
      } catch {
        return false;
      }
    },
    [targets, discoveredHosts, demo, onHostAuthExpired, onTargetUpdated],
  );

  const reconnectHostRef = useRef(reconnectHost);
  useEffect(() => {
    reconnectHostRef.current = reconnectHost;
  }, [reconnectHost]);

  const reconnectAll = useCallback(async () => {
    if (demo) return;
    await Promise.allSettled(targetsRef.current.map((t) => reconnectHostRef.current(t.host.hostId)));
  }, [demo]);

  const buildChildBridge = useCallback(
    (t: ConnectedTarget): Bridge => {
      const hostId = t.host.hostId;
      const reportAuthError = once(() => {
        onHostAuthExpired(t.host, "This iPad was removed or expired on the computer. Pair again to reconnect.");
      });
      const rawFetch = createNativeFetch({ onAuthError: reportAuthError });
      const toInit = (init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: unknown }): RequestInit => {
        const out: RequestInit = {};
        if (!init) return out;
        if (init.method !== undefined) out.method = init.method;
        if (init.headers !== undefined) out.headers = init.headers;
        if (init.body !== undefined) out.body = typeof init.body === "string" ? init.body : new Uint8Array(init.body);
        if (init.signal instanceof AbortSignal) out.signal = init.signal;
        return out;
      };
      const fetchFn: FetchLike = abortingReads((url, init) => {
        if (t.offlineOnly) return Promise.reject(new Error("Offline cache mode"));
        return rawFetch(url, toInit(init));
      });
      const binaryFetch: NonNullable<HttpBridgeOptions["fetchBinary"]> = (url, init) => {
        if (t.offlineOnly) return Promise.reject(new Error("Offline cache mode"));
        return rawFetch(url, toInit(init));
      };
      const esCtor = t.offlineOnly
        ? OFFLINE_EVENT_SOURCE
        : ((t.transport === "lan"
            ? createNativeSseEventSource({ token: t.token, fetchFn: rawFetch, onAuthError: reportAuthError })
            : createPollingEventSource({ token: t.token, fetchFn: rawFetch, onAuthError: reportAuthError })) as unknown as NonNullable<
            HttpBridgeOptions["EventSource"]
          >);
      const opts: HttpBridgeOptions = {
        baseUrl: t.baseUrl,
        token: t.token,
        fetch: fetchFn,
        fetchBinary: binaryFetch,
        EventSource: esCtor,
      };
      const inner = createHttpBridge(opts);
      const readFileBytes = async (projectId: string, folder: string, filePath: string, o?: { workspaceId?: string }) =>
        (await import("@octo/agent-client/fileBytes")).withFileBytes(inner, opts).readFileBytes(projectId, folder, filePath, o);
      const withFiles = Object.assign(inner, { readFileBytes });

      const caching = createCachingBridge({
        inner: withFiles,
        hostId,
        hostName: t.host.nickname?.trim() || t.host.name,
        cache: offlineCache,
        onOfflineSnapshot: (snap) => setOfflineSnapByHost((prev) => ({ ...prev, [hostId]: snap })),
      });
      if (!t.offlineOnly) return caching;

      return new Proxy(caching, {
        get(targetObj, prop, receiver) {
          if (prop === "health") {
            return async () => {
              const ok = await reconnectHostRef.current(hostId);
              if (ok) return { ok: true, version: "0.2.0" };
              throw new Error("Offline cache mode");
            };
          }
          const val = Reflect.get(targetObj, prop, receiver) as unknown;
          return typeof val === "function" ? (val as (...args: unknown[]) => unknown).bind(targetObj) : val;
        },
      });
    },
    [onHostAuthExpired],
  );

  // Synchronize live targets into the stable MultiHostController, reusing unchanged child bridges.
  useEffect(() => {
    if (demo) return undefined;
    const pool = childPoolRef.current;
    const nextIds = new Set(targets.map((t) => t.host.hostId));
    for (const id of [...pool.keys()]) {
      if (!nextIds.has(id)) pool.delete(id);
    }

    const displayNames = disambiguateHostNames(targets.map((t) => t.host));
    const entries: MultiHostEntry[] = targets.map((t) => {
      const id = t.host.hostId;
      const key = targetBridgeKey(t);
      let cached = pool.get(id);
      if (cached?.key !== key) {
        cached = { key, bridge: buildChildBridge(t) };
        pool.set(id, cached);
      }
      return {
        hostId: id,
        name: displayNames.get(id) ?? t.host.name,
        bridge: cached.bridge,
        offlineOnly: t.offlineOnly,
      };
    });

    controller.setHosts(entries);
    return undefined;
  }, [demo, targets, buildChildBridge, controller]);

  // Lazily load `@octo/ui/demo` bridges only in demo mode, keeping each demo computer isolated.
  useEffect(() => {
    if (!demo) return undefined;
    const state = { alive: true };
    const isAlive = () => state.alive;
    const load = async () => {
      const selectedHosts = resolveDemoHosts(demoHostIds);
      if (selectedHosts.length === 0) {
        controller.setHosts([]);
        return;
      }
      const { createDemoComputerBridge } = await import("./demo/parallelDemo");
      if (!isAlive()) return;
      const demoPool = demoPoolRef.current;
      const displayNames = disambiguateHostNames(selectedHosts);
      const entries: MultiHostEntry[] = [];
      for (const h of selectedHosts) {
        let b = demoPool.get(h.hostId);
        if (!b) {
          b = await createDemoComputerBridge(h.hostId);
          if (!isAlive()) return;
          demoPool.set(h.hostId, b);
        }
        entries.push({
          hostId: h.hostId,
          name: displayNames.get(h.hostId) ?? h.name,
          bridge: b,
        });
      }
      if (!isAlive()) return;
      controller.setHosts(entries);
    };
    void load();
    return () => {
      state.alive = false;
    };
  }, [demo, demoHostIds, controller]);

  // Auto-upgrade any tunnel/offline connected target to LAN as soon as Bonjour reveals a matching host.
  const autoTriedLanRef = useRef(new Set<string>());
  useEffect(() => {
    if (demo || discoveredHosts.length === 0) return;
    for (const t of targets) {
      if (!t.offlineOnly && t.transport !== "tunnel") continue;
      const matchingLan = discoveredHosts.filter((d) => !d.hostId || d.hostId === t.host.hostId).flatMap((d) => d.urls);
      if (matchingLan.length === 0) continue;
      const key = `${t.host.hostId}:${t.transport}:${t.offlineOnly ? 1 : 0}:${matchingLan.join("|")}`;
      if (autoTriedLanRef.current.has(key)) continue;
      autoTriedLanRef.current.add(key);
      void reconnectHostRef.current(t.host.hostId);
    }
  }, [demo, targets, discoveredHosts]);

  const currentHostIds = useMemo(() => syncedEntries.map((e) => e.hostId), [syncedEntries]);
  const activeHostId = useMemo(() => {
    const fromProject = activeProjectId ? hostIdOfProject(activeProjectId) : null;
    if (fromProject && currentHostIds.includes(fromProject)) return fromProject;
    return currentHostIds[0] ?? null;
  }, [activeProjectId, currentHostIds]);

  useEffect(() => {
    controller.setActiveHostId(activeHostId);
  }, [controller, activeHostId]);

  const activeTarget = useMemo(() => (activeHostId ? targets.find((t) => t.host.hostId === activeHostId) : undefined) ?? targets[0], [activeHostId, targets]);

  const computers = useMemo<ConnectedComputer[]>(() => {
    if (demo) {
      return syncedEntries.map((entry) => ({
        id: entry.hostId,
        name: entry.name,
        status: "online" as const,
        transport: "lan" as const,
      }));
    }
    const targetById = new Map(targets.map((t) => [t.host.hostId, t]));
    return syncedEntries.map((entry) => {
      const t = targetById.get(entry.hostId);
      const offlineOnly = entry.offlineOnly ?? t?.offlineOnly ?? false;
      const liveHealth = healthByHost[entry.hostId];
      const status: ComputerConnectionStatus =
        t?.status === "auth_error"
          ? "auth_error"
          : t?.status === "reconnecting"
            ? "reconnecting"
            : offlineOnly
              ? "offline"
              : (liveHealth ?? t?.status ?? "online");
      const snap = offlineSnapByHost[entry.hostId] ?? (offlineOnly ? { cachedAt: t?.host.lastSeen ?? "", hostName: entry.name } : null);
      return {
        id: entry.hostId,
        name: entry.name,
        status,
        ...(t ? { transport: t.transport, remoteDevice: { readOnly: t.host.readOnly, permissions: t.host.permissions } } : {}),
        offlineSnapshot: snap,
        ...(t?.error !== undefined ? { error: t.error } : {}),
      };
    });
  }, [demo, syncedEntries, targets, healthByHost, offlineSnapByHost]);

  const activeComputer = useMemo(() => (activeHostId ? computers.find((c) => c.id === activeHostId) : undefined) ?? computers[0], [activeHostId, computers]);

  // Refresh cache stats for LocalDrawer.
  useEffect(() => {
    if (!localDrawerOpen || demo) return undefined;
    let alive = true;
    void offlineCache
      .stats()
      .then((s) => {
        if (alive) setCacheStats(s);
      })
      .catch(() => false);
    return () => {
      alive = false;
    };
  }, [localDrawerOpen, demo]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        if (localDrawerOpen) onCloseLocalDrawer();
        else onOpenLocalDrawer();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [localDrawerOpen, onOpenLocalDrawer, onCloseLocalDrawer]);

  // Keep active host's raw project list cached in LocalDrawer for queueing prompts offline.
  useEffect(() => {
    if (!localDrawerOpen || !hostsReady || !activeHostId) return undefined;
    const entryBridge = controller.getHostEntry(activeHostId)?.bridge;
    if (!entryBridge) return undefined;
    let alive = true;
    void entryBridge
      .listProjects()
      .then((list) => {
        if (alive) setOnlineProjects(list.map((p) => ({ id: p.id, name: p.name })));
      })
      .catch(() => false);
    return () => {
      alive = false;
    };
  }, [localDrawerOpen, hostsReady, activeHostId, controller]);

  const flushQueue = useCallback(async () => {
    if (demo) return;
    let latestState: LocalItemsState | null = null;
    for (const t of targetsRef.current) {
      if (t.offlineOnly || t.status === "auth_error") continue;
      const entryBridge = controller.getHostEntry(t.host.hostId)?.bridge;
      if (!entryBridge) continue;
      const { state } = await localItemsStore.flushPromptsForHost(t.host.hostId, async (item) => {
        await entryBridge.sendMessage(item.projectId, item.text);
      });
      latestState = state;
    }
    if (latestState) onReloadLocalItems(latestState);
  }, [demo, controller, onReloadLocalItems]);

  const onlineHostKey = targets
    .filter((t) => !t.offlineOnly && t.status !== "auth_error")
    .map((t) => t.host.hostId)
    .join("|");
  const hasPendingForOnlineHost = useMemo(
    () =>
      !demo &&
      hostsReady &&
      targets.some((t) => !t.offlineOnly && t.status !== "auth_error" && localItems.queue.some((q) => q.hostId === t.host.hostId && q.status !== "sent")),
    [demo, hostsReady, targets, localItems.queue],
  );
  const flushedKeyRef = useRef("");
  useEffect(() => {
    if (!hasPendingForOnlineHost) return;
    const hasQueued = targets.some(
      (t) => !t.offlineOnly && t.status !== "auth_error" && localItems.queue.some((q) => q.hostId === t.host.hostId && q.status === "queued"),
    );
    if (hasQueued || flushedKeyRef.current !== onlineHostKey) {
      flushedKeyRef.current = onlineHostKey;
      void flushQueue();
    }
  }, [hasPendingForOnlineHost, onlineHostKey, targets, localItems.queue, flushQueue]);

  // App resume/suspend hooks: flush prefs before iOS freeze, and re-probe all connected computers on foreground.
  useEffect(() => {
    return subscribeAppLifecycle({
      onSuspend: () => {
        void mirrorRef.current?.flush();
      },
      onResume: () => {
        void reconnectAll();
      },
    });
  }, [reconnectAll]);

  const capabilities = useMemo(
    () =>
      buildIosHostCapabilities({
        remoteDevice: demo
          ? undefined
          : activeTarget
            ? {
                readOnly: activeTarget.host.readOnly,
                permissions: activeTarget.host.permissions,
              }
            : undefined,
        offlineSnapshot: demo ? null : (activeComputer?.offlineSnapshot ?? null),
        computers,
        computerOfProject: hostIdOfProject,
        onActiveProjectChange: setActiveProjectId,
        ...(demo ? {} : { reconnectComputer: (id: string) => void reconnectHost(id) }),
        disconnectComputer: onDisconnectHost,
        openHostSwitcher: onOpenHostSwitcher,
        openLocalDrawer: onOpenLocalDrawer,
      }),
    [demo, activeTarget, activeComputer?.offlineSnapshot, computers, reconnectHost, onDisconnectHost, onOpenHostSwitcher, onOpenLocalDrawer],
  );

  if (!prefsReady || !hostsReady) return null;

  return (
    <>
      <OctoApp
        key={demo ? "demo" : "live"}
        bridge={controller.bridge}
        bridgeUrl={demo ? "demo" : (activeTarget?.baseUrl ?? targets[0]?.baseUrl ?? "")}
        shell="ios"
        demo={demo}
        host={capabilities}
      />
      {localDrawerOpen && (
        <Suspense fallback={null}>
          <LocalDrawer
            open={localDrawerOpen}
            onClose={onCloseLocalDrawer}
            deviceLabel="On this iPad"
            notes={localItems.notes}
            queue={localItems.queue}
            activeHostId={activeComputer?.id}
            activeHostName={activeComputer?.name}
            onlineProjects={onlineProjects}
            cacheStats={cacheStats}
            onClearCache={
              !demo && activeComputer
                ? async () => {
                    await offlineCache.purgeHost(activeComputer.id);
                    setCacheStats(await offlineCache.stats());
                  }
                : undefined
            }
            onSaveNote={async (input) => {
              onReloadLocalItems(await localItemsStore.upsertNote({ ...input, hostId: activeComputer?.id }));
            }}
            onDeleteNote={async (id) => {
              onReloadLocalItems(await localItemsStore.deleteNote(id));
            }}
            onEnqueuePrompt={async (input) => {
              onReloadLocalItems(await localItemsStore.enqueuePrompt(input));
            }}
            onRemovePrompt={async (id) => {
              onReloadLocalItems(await localItemsStore.removePrompt(id));
            }}
            onFlushQueue={!demo && activeTarget && !activeTarget.offlineOnly ? flushQueue : undefined}
          />
        </Suspense>
      )}
    </>
  );
}

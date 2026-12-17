import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { refreshLanDiscovery, subscribeLanDiscovery } from "./hosts/discovery";
import { hostStore } from "./hosts/hostStore";
import type { DiscoveredHost, HostProfile } from "./hosts/types";
import { subscribeAppLifecycle, subscribeDeepLinks, takePendingDeepLink } from "./native/lifecycle";
import type { LocalItemsState } from "./storage/localItems";
import type { CacheStats } from "./storage/offlineCache";
import { ConnectionError, resolveEndpoint } from "./transport/connection";
import { createNativeFetch } from "./transport/nativeFetch";
import type { ConnectedTarget } from "./WorkspaceShell";

const WorkspaceShell = lazy(() => import("./WorkspaceShell"));
const HostPickerScreen = lazy(() => import("./hosts/HostPickerScreen").then((m) => ({ default: m.HostPickerScreen })));
const LocalDrawer = lazy(() => import("@octo/ui/local").then((m) => ({ default: m.LocalDrawer })));
const loadOfflineCache = () => import("./storage/offlineCache").then((m) => m.offlineCache);
const loadLocalItemsStore = () => import("./storage/localItems").then((m) => m.localItemsStore);

function queryFlag(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([promise.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

const BOOT_IO_TIMEOUT_MS = 4000;

type ConnectOutcome = "connected" | "auth_error" | "unreachable";

export default function App() {
  const demoParam = useMemo(() => queryFlag("demo"), []);
  const initialDemo = demoParam === "1" || demoParam === "parallel";
  const initialDemoParallel = demoParam === "parallel" || (demoParam === "1" && queryFlag("parallel") === "1");
  const [demoMode, setDemoMode] = useState(initialDemo);
  const [demoHostIds, setDemoHostIds] = useState<string[]>(() => (initialDemoParallel ? ["demo_mac_1", "demo_mac_2"] : initialDemo ? ["demo_mac_1"] : []));
  const [loading, setLoading] = useState(!initialDemo);
  const [bootStatus, setBootStatus] = useState("Loading Octo…");
  const [hosts, setHosts] = useState<HostProfile[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredHost[]>([]);
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [targets, setTargets] = useState<ConnectedTarget[]>([]);
  const [showHostPicker, setShowHostPicker] = useState(() => !initialDemo && queryFlag("picker") === "1");
  const [localItems, setLocalItems] = useState<LocalItemsState>({ notes: [], queue: [] });
  const [localDrawerOpen, setLocalDrawerOpen] = useState(false);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const initialPairingUri = useMemo(() => {
    if (typeof window === "undefined") return undefined;
    const hash = window.location.hash;
    const param = queryFlag("pair");
    if (param) return param;
    return hash.includes("pair=") ? window.location.href : undefined;
  }, []);
  const [incomingPairingUri, setIncomingPairingUri] = useState<string | undefined>(initialPairingUri);

  const discoveredRef = useRef(discovered);
  useEffect(() => {
    discoveredRef.current = discovered;
  }, [discovered]);

  const targetsRef = useRef(targets);
  useEffect(() => {
    targetsRef.current = targets;
  }, [targets]);

  const hostsRef = useRef(hosts);
  useEffect(() => {
    hostsRef.current = hosts;
  }, [hosts]);

  const upsertTarget = useCallback((next: ConnectedTarget) => {
    setTargets((prev) => {
      const idx = prev.findIndex((t) => t.host.hostId === next.host.hostId);
      if (idx === -1) return [...prev, next];
      return prev.map((t, i) => (i === idx ? next : t));
    });
  }, []);

  const removeTarget = useCallback((hostId: string) => {
    setTargets((prev) => prev.filter((t) => t.host.hostId !== hostId));
  }, []);

  const connectToHost = useCallback(
    async (host: HostProfile, tokenOverride?: string, opts?: { closePicker?: boolean; silent?: boolean }): Promise<ConnectOutcome> => {
      setConnectingHostId(host.hostId);
      if (!opts?.silent) setConnectionError(null);
      try {
        const token = tokenOverride ?? (await hostStore.getToken(host.hostId));
        if (!token) {
          const msg = `Saved token for ${host.nickname ?? host.name} is missing. Remove and pair this computer again.`;
          if (!opts?.silent) setConnectionError(msg);
          setTargets((prev) => prev.map((t) => (t.host.hostId === host.hostId ? { ...t, status: "auth_error" as const, error: msg } : t)));
          return "auth_error";
        }
        const fetchFn = createNativeFetch();
        const matchingLan = discoveredRef.current.filter((d) => !d.hostId || d.hostId === host.hostId).flatMap((d) => d.urls);
        const resolved = await resolveEndpoint({
          host,
          discoveredLanUrls: matchingLan,
          token,
          fetchFn,
        });
        const mergedLanUrls = Array.from(
          new Set([...(resolved.transport === "lan" ? [resolved.baseUrl] : []), ...(resolved.me.lan_urls ?? []), ...host.lanUrls]),
        ).slice(0, 8);
        const mergedTunnelUrl = resolved.me.tunnel_url ?? (resolved.transport === "tunnel" ? resolved.baseUrl : host.tunnelUrl);
        const updatedHost: HostProfile = {
          ...host,
          name: resolved.me.host_name ?? host.name,
          lanUrls: mergedLanUrls,
          ...(mergedTunnelUrl !== undefined ? { tunnelUrl: mergedTunnelUrl } : {}),
          lastSeen: new Date().toISOString(),
          lastTransport: resolved.transport,
          readOnly: resolved.me.read_only,
          fullWorkspace: Boolean(resolved.me.full_workspace),
          permissions: resolved.me.permissions,
        };
        const nextState = await hostStore.saveHost(updatedHost, tokenOverride, { connect: true });
        setHosts(nextState.hosts);
        upsertTarget({
          host: updatedHost,
          baseUrl: resolved.baseUrl,
          transport: resolved.transport,
          token,
          offlineOnly: false,
          status: "online",
        });
        setIncomingPairingUri(undefined);
        setDemoMode(false);
        if (opts?.closePicker !== false) setShowHostPicker(false);
        return "connected";
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not reach computer.";
        const outcome: ConnectOutcome = err instanceof ConnectionError && err.reason === "auth_expired" ? "auth_error" : "unreachable";
        if (!opts?.silent) setConnectionError(msg);
        setTargets((prev) =>
          prev.map((t) =>
            t.host.hostId === host.hostId ? { ...t, status: outcome === "auth_error" ? ("auth_error" as const) : ("offline" as const), error: msg } : t,
          ),
        );
        return outcome;
      } finally {
        setConnectingHostId((cur) => (cur === host.hostId ? null : cur));
      }
    },
    [upsertTarget],
  );

  const handleDisconnectHost = useCallback(
    (hostId: string) => {
      if (hostId.startsWith("demo_")) {
        setDemoHostIds((prev) => prev.filter((id) => id !== hostId));
        return;
      }
      removeTarget(hostId);
      void hostStore.disconnectHost(hostId).then((next) => setHosts(next.hosts));
    },
    [removeTarget],
  );

  const connectAllSaved = useCallback(() => {
    const unconnected = hostsRef.current.filter((h) => !targetsRef.current.some((t) => t.host.hostId === h.hostId));
    if (unconnected.length === 0) return;
    setConnectionError(null);
    void Promise.all(unconnected.map((host) => connectToHost(host, undefined, { closePicker: true, silent: true }))).then((outcomes) => {
      if (outcomes.every((o) => o !== "connected")) {
        setConnectionError("Could not reach saved computers. Check Wi-Fi, tunnel URL, or open Offline cache.");
      }
    });
  }, [connectToHost]);

  useEffect(() => {
    return subscribeDeepLinks((url) => {
      setDemoMode(false);
      setLocalDrawerOpen(false);
      setConnectionError(null);
      setShowHostPicker(true);
      setIncomingPairingUri(url);
    });
  }, []);

  useEffect(() => {
    const alive = { current: true };
    const isAlive = () => alive.current;
    const init = async () => {
      try {
        const [hostState, items, coldDeepLink] = await Promise.all([
          withTimeout(hostStore.load(), BOOT_IO_TIMEOUT_MS, { activeHostId: null, connectedHostIds: [], hosts: [] }),
          withTimeout(
            loadLocalItemsStore().then((s) => s.load()),
            BOOT_IO_TIMEOUT_MS,
            { notes: [], queue: [] },
          ),
          initialPairingUri ? Promise.resolve(null) : withTimeout(takePendingDeepLink(), BOOT_IO_TIMEOUT_MS, null),
        ]);
        if (!isAlive()) return;
        setHosts(hostState.hosts);
        setLocalItems(items);

        if (coldDeepLink) {
          setIncomingPairingUri(coldDeepLink);
          setShowHostPicker(true);
          return;
        }

        const bootIds = hostState.connectedHostIds.length > 0 ? hostState.connectedHostIds : hostState.activeHostId ? [hostState.activeHostId] : [];
        const bootHosts = bootIds.map((id) => hostState.hosts.find((h) => h.hostId === id)).filter((h): h is HostProfile => h !== undefined);

        if (!initialDemo && !initialPairingUri && queryFlag("picker") !== "1" && bootHosts.length > 0) {
          const firstHost = bootHosts[0];
          setBootStatus(
            bootHosts.length > 1
              ? `Connecting to ${bootHosts.length} computers…`
              : firstHost
                ? `Connecting to ${firstHost.nickname ?? firstHost.name}…`
                : "Connecting…",
          );
          const results = await Promise.all(
            bootHosts.map(async (host) => {
              const outcome = await connectToHost(host, undefined, { closePicker: true, silent: bootHosts.length > 1 });
              if (!isAlive()) return false;
              if (outcome === "connected") return true;
              if (outcome === "unreachable") {
                const cache = await loadOfflineCache();
                const cachedProjects = await withTimeout(cache.getJson(host.hostId, "projects"), BOOT_IO_TIMEOUT_MS, null);
                if (isAlive() && cachedProjects) {
                  const token = (await withTimeout(hostStore.getToken(host.hostId), BOOT_IO_TIMEOUT_MS, null)) ?? "";
                  if (!isAlive()) return false;
                  upsertTarget({
                    host,
                    baseUrl: host.lanUrls[0] ?? host.tunnelUrl ?? "http://offline.local",
                    transport: host.lastTransport ?? "lan",
                    token,
                    offlineOnly: true,
                    status: "offline",
                  });
                  return true;
                }
              }
              return false;
            }),
          );
          if (isAlive() && bootHosts.length > 1) {
            if (results.some(Boolean)) {
              setConnectionError(null);
            } else {
              setConnectionError("Could not reach saved computers.");
            }
          }
        }
      } finally {
        if (isAlive()) setLoading(false);
      }
    };
    void init();

    let unsubDiscovery: (() => void) | null = null;
    void subscribeLanDiscovery((list) => {
      if (alive.current) setDiscovered(list);
    })
      .then((u) => {
        if (alive.current) unsubDiscovery = u;
        else u();
      })
      .catch(() => {});

    return () => {
      alive.current = false;
      unsubDiscovery?.();
    };
    // Run startup boot once on mount; manual selections re-invoke connectToHost.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (demoMode) return undefined;
    return subscribeAppLifecycle({
      onResume: () => {
        void refreshLanDiscovery();
      },
      onSuspend: () => {},
    });
  }, [demoMode]);

  const hasActiveDemo = demoMode && demoHostIds.length > 0;
  const hasWorkspace = demoMode || targets.length > 0;
  const canReturnToWorkspace = hasActiveDemo || targets.length > 0;
  const overlayOpen = !canReturnToWorkspace || showHostPicker || Boolean(incomingPairingUri);

  useEffect(() => {
    if (!localDrawerOpen || hasWorkspace) return undefined;
    let alive = true;
    void loadOfflineCache()
      .then((c) => c.stats())
      .then((s) => {
        if (alive) setCacheStats(s);
      })
      .catch(() => false);
    return () => {
      alive = false;
    };
  }, [localDrawerOpen, hasWorkspace]);

  if (loading) {
    return (
      <div className="grid min-h-dvh place-items-center bg-window text-sm text-fg-2">
        <p>{bootStatus}</p>
      </div>
    );
  }

  const defaultHost = hosts[0];

  return (
    <>
      {hasWorkspace && (
        <div
          ref={(el) => {
            if (el) el.inert = overlayOpen;
          }}
          aria-hidden={overlayOpen || undefined}
          className={overlayOpen ? "pointer-events-none select-none" : undefined}
        >
          <Suspense fallback={null}>
            <WorkspaceShell
              demo={demoMode}
              demoHostIds={demoHostIds}
              targets={targets}
              discoveredHosts={discovered}
              localItems={localItems}
              localDrawerOpen={localDrawerOpen}
              onOpenLocalDrawer={() => setLocalDrawerOpen(true)}
              onCloseLocalDrawer={() => setLocalDrawerOpen(false)}
              onOpenHostSwitcher={() => setShowHostPicker(true)}
              onHostAuthExpired={(host, msg) => {
                if (targetsRef.current.length <= 1) setShowHostPicker(true);
                setTargets((prev) => prev.map((t) => (t.host.hostId === host.hostId ? { ...t, status: "auth_error" as const, error: msg } : t)));
                setConnectionError(`${host.nickname ?? host.name}: ${msg}`);
              }}
              onTargetUpdated={(updatedTarget) => {
                upsertTarget(updatedTarget);
                setHosts((prev) => prev.map((h) => (h.hostId === updatedTarget.host.hostId ? updatedTarget.host : h)));
              }}
              onDisconnectHost={handleDisconnectHost}
              onReloadLocalItems={setLocalItems}
            />
          </Suspense>
        </div>
      )}

      {overlayOpen && (
        <div className={hasWorkspace ? "fixed inset-0 z-50 overflow-y-auto bg-window" : undefined}>
          <Suspense fallback={null}>
            <HostPickerScreen
              hosts={hosts}
              discoveredHosts={discovered}
              connectedTargets={targets}
              canReturnToWorkspace={canReturnToWorkspace}
              connectingHostId={connectingHostId}
              connectionError={connectionError}
              initialPairingUri={incomingPairingUri}
              demoMode={demoMode}
              demoHostIds={demoHostIds}
              onReturnToWorkspace={() => {
                setIncomingPairingUri(undefined);
                setShowHostPicker(false);
              }}
              onSelectHost={(host) => void connectToHost(host)}
              onConnectAll={connectAllSaved}
              onDisconnectHost={handleDisconnectHost}
              onBrowseOffline={(host) => {
                void (async () => {
                  const token = (await hostStore.getToken(host.hostId)) ?? "";
                  upsertTarget({
                    host,
                    baseUrl: host.lanUrls[0] ?? host.tunnelUrl ?? "http://offline.local",
                    transport: host.lastTransport ?? "lan",
                    token,
                    offlineOnly: true,
                    status: "offline",
                  });
                  const next = await hostStore.connectHost(host.hostId);
                  setHosts(next.hosts);
                  setDemoMode(false);
                  setShowHostPicker(false);
                })();
              }}
              onRenameHost={(hostId, nickname) => {
                void hostStore.updateHostMetadata(hostId, { nickname: nickname ?? "" }).then((next) => {
                  setHosts(next.hosts);
                  const updated = next.hosts.find((h) => h.hostId === hostId);
                  if (updated) {
                    setTargets((prev) => prev.map((t) => (t.host.hostId === hostId ? { ...t, host: updated } : t)));
                  }
                });
              }}
              onForgetHost={(hostId) => {
                removeTarget(hostId);
                void hostStore.removeHost(hostId).then((next) => setHosts(next.hosts));
              }}
              onUpdateTunnelUrl={(hostId, tunnelUrl) => {
                void hostStore.updateHostMetadata(hostId, { tunnelUrl }).then((next) => {
                  setHosts(next.hosts);
                  const updated = next.hosts.find((h) => h.hostId === hostId);
                  if (updated) void connectToHost(updated);
                });
              }}
              onRefreshDiscovery={() => {
                void refreshLanDiscovery();
              }}
              onPaired={(profile, token) => {
                void hostStore.saveHost(profile, token, { connect: true }).then((next) => {
                  setHosts(next.hosts);
                  void connectToHost(profile, token);
                });
              }}
              onOpenLocalDrawer={() => {
                if (canReturnToWorkspace) setShowHostPicker(false);
                setLocalDrawerOpen(true);
              }}
              onOpenDemo={() => {
                setDemoMode(true);
                setDemoHostIds((prev) => (prev.length > 0 ? prev : ["demo_mac_1", "demo_mac_2"]));
                setShowHostPicker(false);
              }}
              onToggleDemoHost={(hostId, enabled) => {
                setDemoHostIds((prev) => {
                  if (enabled) return prev.includes(hostId) ? prev : [...prev, hostId];
                  return prev.filter((id) => id !== hostId);
                });
              }}
            />
          </Suspense>
        </div>
      )}

      {!hasWorkspace && localDrawerOpen && (
        <Suspense fallback={null}>
          <LocalDrawer
            open={localDrawerOpen}
            onClose={() => setLocalDrawerOpen(false)}
            deviceLabel="On this iPad"
            notes={localItems.notes}
            queue={localItems.queue}
            activeHostId={defaultHost?.hostId}
            activeHostName={defaultHost?.nickname ?? defaultHost?.name}
            onlineProjects={[]}
            cacheStats={cacheStats}
            onClearCache={
              defaultHost
                ? async () => {
                    const cache = await loadOfflineCache();
                    await cache.purgeHost(defaultHost.hostId);
                    setCacheStats(await cache.stats());
                  }
                : undefined
            }
            onSaveNote={async (input) => {
              const store = await loadLocalItemsStore();
              setLocalItems(await store.upsertNote({ ...input, hostId: defaultHost?.hostId }));
            }}
            onDeleteNote={async (id) => {
              const store = await loadLocalItemsStore();
              setLocalItems(await store.deleteNote(id));
            }}
            onEnqueuePrompt={async (input) => {
              const store = await loadLocalItemsStore();
              setLocalItems(await store.enqueuePrompt(input));
            }}
            onRemovePrompt={async (id) => {
              const store = await loadLocalItemsStore();
              setLocalItems(await store.removePrompt(id));
            }}
          />
        </Suspense>
      )}
    </>
  );
}

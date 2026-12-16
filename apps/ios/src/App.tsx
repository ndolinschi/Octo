import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { refreshLanDiscovery, subscribeLanDiscovery } from "./hosts/discovery";
import { HostPickerScreen } from "./hosts/HostPickerScreen";
import { hostStore } from "./hosts/hostStore";
import type { DiscoveredHost, HostProfile } from "./hosts/types";
import { subscribeAppLifecycle, subscribeDeepLinks, takePendingDeepLink } from "./native/lifecycle";
import type { LocalItemsState } from "./storage/localItems";
import type { CacheStats } from "./storage/offlineCache";
import { ConnectionError, resolveEndpoint } from "./transport/connection";
import { createNativeFetch } from "./transport/nativeFetch";
import type { ConnectedTarget } from "./WorkspaceShell";

const WorkspaceShell = lazy(() => import("./WorkspaceShell"));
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
  const initialDemo = useMemo(() => queryFlag("demo") === "1", []);
  const [demoMode, setDemoMode] = useState(initialDemo);
  const [loading, setLoading] = useState(!initialDemo);
  const [bootStatus, setBootStatus] = useState("Loading Octo…");
  const [hosts, setHosts] = useState<HostProfile[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredHost[]>([]);
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [target, setTarget] = useState<ConnectedTarget | null>(null);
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

  const discoveredLanUrls = useMemo(
    () => discovered.filter((d) => !d.hostId || !target || d.hostId === target.host.hostId).flatMap((d) => d.urls),
    [discovered, target],
  );

  const discoveredRef = useRef(discovered);
  useEffect(() => {
    discoveredRef.current = discovered;
  }, [discovered]);

  const connectToHost = useCallback(async (host: HostProfile, tokenOverride?: string): Promise<ConnectOutcome> => {
    setConnectingHostId(host.hostId);
    setConnectionError(null);
    try {
      const token = tokenOverride ?? (await hostStore.getToken(host.hostId));
      if (!token) {
        setConnectionError(`Saved token for ${host.name} is missing. Remove and pair this laptop again.`);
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
      const nextState = await hostStore.saveHost(updatedHost);
      setHosts(nextState.hosts);
      setTarget({
        host: updatedHost,
        baseUrl: resolved.baseUrl,
        transport: resolved.transport,
        token,
        offlineOnly: false,
      });
      setIncomingPairingUri(undefined);
      setDemoMode(false);
      return "connected";
    } catch (err) {
      if (err instanceof ConnectionError) {
        setConnectionError(err.message);
        return err.reason === "auth_expired" ? "auth_error" : "unreachable";
      }
      setConnectionError(err instanceof Error ? err.message : "Could not reach laptop.");
      return "unreachable";
    } finally {
      setConnectingHostId(null);
    }
  }, []);

  useEffect(() => {
    return subscribeDeepLinks((url) => {
      setDemoMode(false);
      setTarget(null);
      setLocalDrawerOpen(false);
      setConnectionError(null);
      setIncomingPairingUri(url);
    });
  }, []);

  useEffect(() => {
    const alive = { current: true };
    const isAlive = () => alive.current;
    const init = async () => {
      try {
        const [hostState, items, coldDeepLink] = await Promise.all([
          withTimeout(hostStore.load(), BOOT_IO_TIMEOUT_MS, { activeHostId: null, hosts: [] }),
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
          return;
        }

        if (!initialDemo && !initialPairingUri && queryFlag("picker") !== "1" && hostState.activeHostId) {
          const active = hostState.hosts.find((h) => h.hostId === hostState.activeHostId);
          if (active) {
            setBootStatus(`Connecting to ${active.name}…`);
            const outcome = await connectToHost(active);
            if (!isAlive()) return;
            if (outcome === "unreachable") {
              const cache = await loadOfflineCache();
              const cachedProjects = await withTimeout(cache.getJson(active.hostId, "projects"), BOOT_IO_TIMEOUT_MS, null);
              if (isAlive() && cachedProjects) {
                const token = (await withTimeout(hostStore.getToken(active.hostId), BOOT_IO_TIMEOUT_MS, null)) ?? "";
                if (!isAlive()) return;
                setConnectionError(null);
                setTarget({
                  host: active,
                  baseUrl: active.lanUrls[0] ?? active.tunnelUrl ?? "http://offline.local",
                  transport: active.lastTransport ?? "lan",
                  token,
                  offlineOnly: true,
                });
              }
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

  useEffect(() => {
    if (!localDrawerOpen || demoMode || target) return undefined;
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
  }, [localDrawerOpen, demoMode, target]);

  if (demoMode || target) {
    return (
      <Suspense fallback={null}>
        <WorkspaceShell
          demo={demoMode}
          target={target ?? undefined}
          discoveredLanUrls={discoveredLanUrls}
          localItems={localItems}
          localDrawerOpen={localDrawerOpen}
          onOpenLocalDrawer={() => setLocalDrawerOpen(true)}
          onCloseLocalDrawer={() => setLocalDrawerOpen(false)}
          onOpenHostSwitcher={() => {
            setDemoMode(false);
            setTarget(null);
          }}
          onAuthExpired={(host, msg) => {
            setTarget(null);
            setConnectionError(`${host.name}: ${msg}`);
          }}
          onHostUpdated={(updated) => {
            setHosts((prev) => prev.map((h) => (h.hostId === updated.hostId ? updated : h)));
          }}
          onReloadLocalItems={setLocalItems}
        />
      </Suspense>
    );
  }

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
      <HostPickerScreen
        hosts={hosts}
        discoveredHosts={discovered}
        connectingHostId={connectingHostId}
        connectionError={connectionError}
        initialPairingUri={incomingPairingUri}
        onSelectHost={(host) => void connectToHost(host)}
        onBrowseOffline={(host) => {
          void (async () => {
            const token = (await hostStore.getToken(host.hostId)) ?? "";
            setTarget({
              host,
              baseUrl: host.lanUrls[0] ?? host.tunnelUrl ?? "http://offline.local",
              transport: host.lastTransport ?? "lan",
              token,
              offlineOnly: true,
            });
          })();
        }}
        onForgetHost={(hostId) => {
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
          void hostStore.saveHost(profile, token).then((next) => {
            setHosts(next.hosts);
            void connectToHost(profile, token);
          });
        }}
        onOpenLocalDrawer={() => setLocalDrawerOpen(true)}
        onOpenDemo={() => setDemoMode(true)}
      />
      {localDrawerOpen && (
        <Suspense fallback={null}>
          <LocalDrawer
            open={localDrawerOpen}
            onClose={() => setLocalDrawerOpen(false)}
            deviceLabel="On this iPad"
            notes={localItems.notes}
            queue={localItems.queue}
            activeHostId={defaultHost?.hostId}
            activeHostName={defaultHost?.name}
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

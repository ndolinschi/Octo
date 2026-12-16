import {
  abortingReads,
  createHttpBridge,
  type Bridge,
  type EventSourceCtor,
  type EventSourceLike,
  type FetchLike,
  type HttpBridgeOptions,
} from "@octo/agent-client";
import { hydratePrefs, OctoApp, onPrefWrite, snapshotPrefs } from "@octo/ui";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hostStore } from "./hosts/hostStore";
import type { HostProfile, TransportKind } from "./hosts/types";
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
};

function once(fn: () => void): () => void {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    fn();
  };
}

export default function WorkspaceShell({
  demo = false,
  target,
  discoveredLanUrls,
  localItems,
  localDrawerOpen,
  onOpenLocalDrawer,
  onCloseLocalDrawer,
  onOpenHostSwitcher,
  onAuthExpired,
  onHostUpdated,
  onReloadLocalItems,
}: {
  demo?: boolean;
  target?: ConnectedTarget | undefined;
  discoveredLanUrls: readonly string[];
  localItems: LocalItemsState;
  localDrawerOpen: boolean;
  onOpenLocalDrawer(): void;
  onCloseLocalDrawer(): void;
  onOpenHostSwitcher(): void;
  onAuthExpired(host: HostProfile, message: string): void;
  onHostUpdated(host: HostProfile): void;
  onReloadLocalItems(next: LocalItemsState): void;
}) {
  const [prefsReady, setPrefsReady] = useState(false);
  const [demoBridge, setDemoBridge] = useState<Bridge | null>(null);
  const [snapOverride, setSnapOverride] = useState<{ base: ConnectedTarget; snap: OfflineSnapshotBanner | null } | null>(null);
  const [onlineProjects, setOnlineProjects] = useState<{ id: string; name: string }[]>([]);
  const [reconnected, setReconnected] = useState<{ base: ConnectedTarget; next: ConnectedTarget } | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);

  const liveTarget = target && reconnected?.base === target ? reconnected.next : target;
  const offlineSnap = useMemo<OfflineSnapshotBanner | null>(
    () =>
      liveTarget
        ? snapOverride?.base === liveTarget
          ? snapOverride.snap
          : liveTarget.offlineOnly
            ? { cachedAt: liveTarget.host.lastSeen ?? "", hostName: liveTarget.host.name }
            : null
        : null,
    [liveTarget, snapOverride],
  );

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

  // Load `@octo/ui/demo` lazily only when `?demo=1` or Demo button was chosen.
  useEffect(() => {
    if (!demo) return undefined;
    let alive = true;
    void import("@octo/ui/demo").then((m) => {
      if (alive) setDemoBridge(m.createDemoBridge());
    });
    return () => {
      alive = false;
    };
  }, [demo]);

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

  const resumeAuthNotifiedRef = useRef(false);
  const tryReconnect = useCallback(async (): Promise<boolean> => {
    if (!liveTarget || !target || demo) return false;
    try {
      const rawFetch = createNativeFetch({
        onAuthError: () => {
          if (resumeAuthNotifiedRef.current) return;
          resumeAuthNotifiedRef.current = true;
          onAuthExpired(liveTarget.host, "This iPad was removed or expired on the laptop. Pair again to reconnect.");
        },
      });
      const resolved = await resolveEndpoint({
        host: liveTarget.host,
        discoveredLanUrls,
        token: liveTarget.token,
        fetchFn: rawFetch,
      });
      const mergedLanUrls = [
        ...new Set([...(resolved.transport === "lan" ? [resolved.baseUrl] : []), ...(resolved.me.lan_urls ?? []), ...liveTarget.host.lanUrls]),
      ].slice(0, 8);
      const mergedTunnelUrl = resolved.me.tunnel_url ?? (resolved.transport === "tunnel" ? resolved.baseUrl : liveTarget.host.tunnelUrl);
      const nextHost: HostProfile = {
        ...liveTarget.host,
        name: resolved.me.host_name ?? liveTarget.host.name,
        lanUrls: mergedLanUrls,
        ...(mergedTunnelUrl !== undefined ? { tunnelUrl: mergedTunnelUrl } : {}),
        lastSeen: new Date().toISOString(),
        lastTransport: resolved.transport,
        readOnly: resolved.me.read_only,
        fullWorkspace: Boolean(resolved.me.full_workspace),
        permissions: resolved.me.permissions,
      };
      await hostStore.saveHost(nextHost);
      onHostUpdated(nextHost);
      const nextTarget: ConnectedTarget = {
        ...liveTarget,
        host: nextHost,
        baseUrl: resolved.baseUrl,
        transport: resolved.transport,
        offlineOnly: false,
      };
      setReconnected({ base: target, next: nextTarget });
      setSnapOverride({ base: nextTarget, snap: null });
      return true;
    } catch {
      return false;
    }
  }, [liveTarget, target, demo, discoveredLanUrls, onAuthExpired, onHostUpdated]);

  const tryReconnectRef = useRef(tryReconnect);
  useEffect(() => {
    tryReconnectRef.current = tryReconnect;
  }, [tryReconnect]);

  const autoTriedLanKeyRef = useRef("");
  useEffect(() => {
    if (!liveTarget || (!liveTarget.offlineOnly && liveTarget.transport !== "tunnel") || demo || discoveredLanUrls.length === 0) return;
    const key = `${liveTarget.host.hostId}:${liveTarget.transport}:${liveTarget.offlineOnly ? 1 : 0}:${discoveredLanUrls.join("|")}`;
    if (autoTriedLanKeyRef.current === key) return;
    autoTriedLanKeyRef.current = key;
    void tryReconnectRef.current();
  }, [liveTarget, demo, discoveredLanUrls]);

  const liveBridge = useMemo<Bridge | null>(() => {
    if (demo || !liveTarget) return null;
    const reportAuthError = once(() => {
      onAuthExpired(liveTarget.host, "This iPad was removed or expired on the laptop. Pair again to reconnect.");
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
      if (liveTarget.offlineOnly) return Promise.reject(new Error("Offline cache mode"));
      return rawFetch(url, toInit(init));
    });
    const binaryFetch: NonNullable<HttpBridgeOptions["fetchBinary"]> = (url, init) => {
      if (liveTarget.offlineOnly) return Promise.reject(new Error("Offline cache mode"));
      return rawFetch(url, toInit(init));
    };

    const esCtor = liveTarget.offlineOnly
      ? OFFLINE_EVENT_SOURCE
      : ((liveTarget.transport === "lan"
          ? createNativeSseEventSource({ token: liveTarget.token, fetchFn: rawFetch, onAuthError: reportAuthError })
          : createPollingEventSource({ token: liveTarget.token, fetchFn: rawFetch, onAuthError: reportAuthError })) as unknown as NonNullable<
          HttpBridgeOptions["EventSource"]
        >);

    const opts: HttpBridgeOptions = {
      baseUrl: liveTarget.baseUrl,
      token: liveTarget.token,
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
      hostId: liveTarget.host.hostId,
      hostName: liveTarget.host.name,
      cache: offlineCache,
      onOfflineSnapshot: (snap) => setSnapOverride({ base: liveTarget, snap }),
    });
    if (!liveTarget.offlineOnly) return caching;

    return new Proxy(caching, {
      get(targetObj, prop, receiver) {
        if (prop === "health") {
          return async () => {
            const ok = await tryReconnectRef.current();
            if (ok) return { ok: true, version: "0.2.0" };
            throw new Error("Offline cache mode");
          };
        }
        const val = Reflect.get(targetObj, prop, receiver) as unknown;
        return typeof val === "function" ? (val as (...args: unknown[]) => unknown).bind(targetObj) : val;
      },
    });
  }, [demo, liveTarget, onAuthExpired]);

  const activeBridge = demo ? demoBridge : liveBridge;

  // Keep project list cached in LocalDrawer for queueing prompts offline.
  useEffect(() => {
    if (!activeBridge) return undefined;
    let alive = true;
    void activeBridge
      .listProjects()
      .then((list) => {
        if (alive) setOnlineProjects(list.map((p) => ({ id: p.id, name: p.name })));
      })
      .catch(() => false);
    return () => {
      alive = false;
    };
  }, [activeBridge]);

  const flushQueue = useCallback(async () => {
    if (!liveTarget || !liveBridge || liveTarget.offlineOnly) return;
    const { state } = await localItemsStore.flushPromptsForHost(liveTarget.host.hostId, async (item) => {
      await liveBridge.sendMessage(item.projectId, item.text);
    });
    onReloadLocalItems(state);
  }, [liveTarget, liveBridge, onReloadLocalItems]);

  const hasQueuedForHost = Boolean(
    liveTarget && !liveTarget.offlineOnly && localItems.queue.some((q) => q.hostId === liveTarget.host.hostId && q.status === "queued"),
  );
  const hasAnyPendingForHost = Boolean(
    liveTarget && !liveTarget.offlineOnly && localItems.queue.some((q) => q.hostId === liveTarget.host.hostId && q.status !== "sent"),
  );
  const flushedBridgeRef = useRef<Bridge | null>(null);
  useEffect(() => {
    if (!liveTarget || liveTarget.offlineOnly || !liveBridge) return;
    const freshBridge = flushedBridgeRef.current !== liveBridge;
    if (hasQueuedForHost || (freshBridge && hasAnyPendingForHost)) {
      flushedBridgeRef.current = liveBridge;
      void flushQueue();
    }
  }, [liveTarget, liveBridge, hasQueuedForHost, hasAnyPendingForHost, flushQueue]);

  // App resume/suspend hooks: flush prefs before iOS freeze, and re-probe LAN + permissions on foreground.
  useEffect(() => {
    return subscribeAppLifecycle({
      onSuspend: () => {
        void mirrorRef.current?.flush();
      },
      onResume: () => {
        void tryReconnect();
      },
    });
  }, [tryReconnect]);

  const capabilities = useMemo(
    () =>
      buildIosHostCapabilities({
        remoteDevice: demo
          ? undefined
          : liveTarget
            ? {
                readOnly: liveTarget.host.readOnly,
                permissions: liveTarget.host.permissions,
              }
            : undefined,
        offlineSnapshot: demo ? null : offlineSnap,
        openHostSwitcher: onOpenHostSwitcher,
        openLocalDrawer: onOpenLocalDrawer,
      }),
    [demo, liveTarget, offlineSnap, onOpenHostSwitcher, onOpenLocalDrawer],
  );

  if (!prefsReady || !activeBridge) return null;

  return (
    <>
      <OctoApp bridge={activeBridge} bridgeUrl={demo ? "demo" : (liveTarget?.baseUrl ?? "")} shell="ios" demo={demo} host={capabilities} />
      {localDrawerOpen && (
        <Suspense fallback={null}>
          <LocalDrawer
            open={localDrawerOpen}
            onClose={onCloseLocalDrawer}
            deviceLabel="On this iPad"
            notes={localItems.notes}
            queue={localItems.queue}
            activeHostId={liveTarget?.host.hostId}
            activeHostName={liveTarget?.host.name}
            onlineProjects={onlineProjects}
            cacheStats={cacheStats}
            onClearCache={
              !demo && liveTarget
                ? async () => {
                    await offlineCache.purgeHost(liveTarget.host.hostId);
                    setCacheStats(await offlineCache.stats());
                  }
                : undefined
            }
            onSaveNote={async (input) => {
              onReloadLocalItems(await localItemsStore.upsertNote({ ...input, hostId: liveTarget?.host.hostId }));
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
            onFlushQueue={liveTarget && !liveTarget.offlineOnly ? flushQueue : undefined}
          />
        </Suspense>
      )}
    </>
  );
}

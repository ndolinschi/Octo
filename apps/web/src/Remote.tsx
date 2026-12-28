import { abortingReads, createHttpBridge, type Bridge } from "@octo/agent-client";
import {
  createBrowserLocalItemsAdapter,
  createBrowserOfflineCache,
  createCachingBridge,
  createLocalItemsStore,
  type CacheStats,
  type LocalItemsState,
  type OfflineSnapshotBanner,
} from "@octo/agent-client/offline";
import { OctoApp, type HostCapabilities } from "@octo/ui";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { deviceOf, WEB_PHONE_QUERY } from "./device";
import { guardedFetch } from "./guardedFetch";
import type { Me } from "./pairing";
import { pollingEventSource } from "./pollingEventSource";

const LocalDrawer = lazy(() => import("@octo/ui/local").then((m) => ({ default: m.LocalDrawer })));

/** Whether the window is phone-sized (`WEB_PHONE_QUERY`), following rotation and resizing. */
function usePhoneWindow(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mql = window.matchMedia(WEB_PHONE_QUERY);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    },
    () => window.matchMedia(WEB_PHONE_QUERY).matches,
  );
}

/**
 * The paired web client: lazily loaded so the initial pairing screen does not download `@octo/ui` or `@octo/agent-client`.
 */
export default function Remote({ token, base, me, onGone }: { token: string; base: string; me: Me; onGone(): void }) {
  const hostId = me.host_id ?? base;
  const hostName = me.host_name ?? "your computer";
  const cache = useMemo(() => createBrowserOfflineCache(), []);
  const localStore = useMemo(() => createLocalItemsStore(createBrowserLocalItemsAdapter(hostId)), [hostId]);

  const [offlineSnap, setOfflineSnap] = useState<OfflineSnapshotBanner | null>(null);
  const [localItems, setLocalItems] = useState<LocalItemsState>({ notes: [], queue: [] });
  const [localDrawerOpen, setLocalDrawerOpen] = useState(false);
  const [onlineProjects, setOnlineProjects] = useState<{ id: string; name: string }[]>([]);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);

  const bridge = useMemo<Bridge>(() => {
    const f = guardedFetch(window.fetch.bind(window), onGone);
    // P2-4: a read never answered gives its connection back after 12 s (the long poll passes its own signal and deadline).
    const inner = createHttpBridge({
      baseUrl: base,
      token,
      fetch: abortingReads(f.fetch),
      fetchBinary: f.fetchBinary,
      EventSource: pollingEventSource({ token, fetch: f.poll }),
    });
    return createCachingBridge({
      inner,
      hostId,
      hostName,
      cache,
      onOfflineSnapshot: setOfflineSnap,
    });
  }, [token, base, hostId, hostName, cache, onGone]);

  useEffect(() => {
    let alive = true;
    void localStore.load().then((state) => {
      if (alive) setLocalItems(state);
    });
    void bridge
      .listProjects()
      .then((list) => {
        if (alive) setOnlineProjects(list.map((p) => ({ id: p.id, name: p.name })));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [localStore, bridge]);

  useEffect(() => {
    if (!localDrawerOpen) return undefined;
    let alive = true;
    void cache
      .stats()
      .then((s) => {
        if (alive) setCacheStats(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [localDrawerOpen, cache]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        setLocalDrawerOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const flushQueue = useCallback(async () => {
    const cur = await localStore.load();
    const hasPending = cur.queue.some((q) => q.hostId === hostId && q.status !== "sent");
    if (!hasPending) return;
    const { state } = await localStore.flushPromptsForHost(hostId, async (item) => {
      await bridge.sendMessage(item.projectId, item.text);
    });
    setLocalItems(state);
  }, [localStore, hostId, bridge]);

  useEffect(() => {
    const onOnline = () => void flushQueue();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [flushQueue]);

  const phone = usePhoneWindow();
  // The layout is the web host's choice (see `WEB_PHONE_QUERY`); what the device may do comes from `/pair/me`.
  const host = useMemo<HostCapabilities>(
    () => ({
      layout: phone ? "phone" : "desktop",
      remoteDevice: deviceOf(me),
      offlineSnapshot: offlineSnap,
      openLocalDrawer: () => setLocalDrawerOpen(true),
      haptic(kind) {
        if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
        navigator.vibrate(kind === "error" ? [25, 40, 25] : kind === "success" ? 15 : 8);
      },
      async shareFile(file) {
        const bytes = typeof file.content === "string" ? new TextEncoder().encode(file.content) : new Uint8Array(file.content);
        const blob = new Blob([bytes], { type: file.mimeType });
        if (typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof File === "function") {
          const shared = new File([blob], file.name, { type: file.mimeType });
          if (navigator.canShare?.({ files: [shared] })) {
            try {
              await navigator.share({ files: [shared], title: file.name });
              return;
            } catch (err) {
              if (err instanceof DOMException && err.name === "AbortError") return;
            }
          }
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      },
    }),
    [phone, me, offlineSnap],
  );

  return (
    <>
      <OctoApp bridge={bridge} bridgeUrl={base} shell="web" host={host} />
      {localDrawerOpen && (
        <Suspense fallback={null}>
          <LocalDrawer
            open={localDrawerOpen}
            onClose={() => setLocalDrawerOpen(false)}
            notes={localItems.notes}
            queue={localItems.queue}
            activeHostId={hostId}
            activeHostName={hostName}
            onlineProjects={onlineProjects}
            cacheStats={cacheStats}
            onClearCache={async () => {
              await cache.purgeHost(hostId);
              setCacheStats(await cache.stats());
            }}
            onSaveNote={async (input) => {
              setLocalItems(await localStore.upsertNote({ ...input, hostId }));
            }}
            onDeleteNote={async (id) => {
              setLocalItems(await localStore.deleteNote(id));
            }}
            onEnqueuePrompt={async (input) => {
              setLocalItems(await localStore.enqueuePrompt(input));
            }}
            onRemovePrompt={async (id) => {
              setLocalItems(await localStore.removePrompt(id));
            }}
            onFlushQueue={flushQueue}
          />
        </Suspense>
      )}
    </>
  );
}

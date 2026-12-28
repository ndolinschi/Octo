import {
  createBrowserOfflineCache,
  createOfflineCache,
  type CachedSnapshot,
  type CacheStats,
  type OfflineCache,
  type OfflineCacheAdapter,
} from "@octo/agent-client/offline";
import { invokeNative, invokeVoid, isTauri } from "../native/ipc";
import { base64ToBytes, bytesToBase64 } from "../transport/nativeFetch";

export { createOfflineCache, type CachedSnapshot, type CacheStats, type OfflineCache, type OfflineCacheAdapter };

const BROWSER_CACHE_PREFIX = "octo.ios.cache.";
const FALLBACK_MAX_BYTES = 50 * 1024 * 1024;

export const defaultOfflineCacheAdapter: OfflineCacheAdapter = {
  async put(hostId, cacheKey, payloadBytes, cachedAt) {
    if (isTauri()) {
      await invokeVoid("octo_cache_put", {
        hostId,
        cacheKey,
        payloadBase64: bytesToBase64(payloadBytes),
        cachedAt,
      });
      return;
    }
    try {
      const json = JSON.stringify({ payloadBase64: bytesToBase64(payloadBytes), cachedAt });
      window.localStorage.setItem(`${BROWSER_CACHE_PREFIX}${hostId}:${cacheKey}`, json);
    } catch {
      // Browser fallback quota full.
    }
  },
  async get(hostId, cacheKey) {
    if (isTauri()) {
      const row = await invokeNative<{ payloadBase64: string; cachedAt: string } | null>("octo_cache_get", {
        hostId,
        cacheKey,
      });
      if (!row) return null;
      return { payloadBytes: base64ToBytes(row.payloadBase64), cachedAt: row.cachedAt };
    }
    try {
      const raw = window.localStorage.getItem(`${BROWSER_CACHE_PREFIX}${hostId}:${cacheKey}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { payloadBase64: string; cachedAt: string };
      return { payloadBytes: base64ToBytes(parsed.payloadBase64), cachedAt: parsed.cachedAt };
    } catch {
      return null;
    }
  },
  async purgeHost(hostId) {
    if (isTauri()) return await invokeNative<number>("octo_cache_purge_host", { hostId });
    let count = 0;
    try {
      const prefix = `${BROWSER_CACHE_PREFIX}${hostId}:`;
      for (const key of Object.keys(window.localStorage)) {
        if (key.startsWith(prefix)) {
          window.localStorage.removeItem(key);
          count++;
        }
      }
    } catch {
      // Storage unavailable.
    }
    return count;
  },
  async stats() {
    if (isTauri()) return await invokeNative<CacheStats>("octo_cache_stats");
    let entryCount = 0;
    let totalBytes = 0;
    try {
      for (const key of Object.keys(window.localStorage)) {
        if (!key.startsWith(BROWSER_CACHE_PREFIX)) continue;
        entryCount++;
        const raw = window.localStorage.getItem(key);
        if (raw) totalBytes += raw.length * 2;
      }
    } catch {
      // Storage unavailable.
    }
    return { entryCount, totalBytes, maxBytes: FALLBACK_MAX_BYTES };
  },
};

export const offlineCache: OfflineCache = isTauri()
  ? createOfflineCache(defaultOfflineCacheAdapter)
  : createBrowserOfflineCache({ dbName: "octo-ios-offline-cache-v1", maxBytes: FALLBACK_MAX_BYTES });

import { invokeNative, invokeVoid, isTauri } from "../native/ipc";
import type { HostProfile } from "./types";

export type HostsFileState = {
  activeHostId: string | null;
  hosts: HostProfile[];
};

export type HostStorageAdapter = {
  readHostsJson(): Promise<string | null>;
  writeHostsJson(raw: string): Promise<void>;
  setToken(hostId: string, token: string): Promise<void>;
  getToken(hostId: string): Promise<string | null>;
  deleteToken(hostId: string): Promise<void>;
  purgeHostCache?(hostId: string): Promise<void>;
};

const EMPTY_STATE: HostsFileState = { activeHostId: null, hosts: [] };
const BROWSER_HOSTS_KEY = "octo.ios.hosts.v1";
const BROWSER_TOKEN_PREFIX = "octo.ios.token.";

function safeLocalGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalSet(key: string, val: string): void {
  try {
    window.localStorage.setItem(key, val);
  } catch {
    // Storage unavailable.
  }
}

function safeLocalRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable.
  }
}

export const defaultHostStorageAdapter: HostStorageAdapter = {
  async readHostsJson() {
    if (isTauri()) return await invokeNative<string | null>("octo_storage_read_json", { name: "hosts.json" });
    return safeLocalGet(BROWSER_HOSTS_KEY);
  },
  async writeHostsJson(raw) {
    if (isTauri()) {
      await invokeVoid("octo_storage_write_json", { name: "hosts.json", content: raw });
      return;
    }
    safeLocalSet(BROWSER_HOSTS_KEY, raw);
  },
  async setToken(hostId, token) {
    if (isTauri()) {
      await invokeVoid("octo_token_set", { hostId, token });
      return;
    }
    safeLocalSet(`${BROWSER_TOKEN_PREFIX}${hostId}`, token);
  },
  async getToken(hostId) {
    if (isTauri()) return await invokeNative<string | null>("octo_token_get", { hostId });
    return safeLocalGet(`${BROWSER_TOKEN_PREFIX}${hostId}`);
  },
  async deleteToken(hostId) {
    if (isTauri()) {
      await invokeVoid("octo_token_delete", { hostId });
      return;
    }
    safeLocalRemove(`${BROWSER_TOKEN_PREFIX}${hostId}`);
  },
  async purgeHostCache(hostId) {
    if (isTauri()) await invokeNative<number>("octo_cache_purge_host", { hostId });
  },
};

function parseState(raw: string | null): HostsFileState {
  if (!raw) return EMPTY_STATE;
  try {
    const parsed = JSON.parse(raw) as { activeHostId?: unknown; hosts?: unknown };
    const hosts = Array.isArray(parsed.hosts)
      ? parsed.hosts.filter((h): h is HostProfile => typeof h === "object" && h !== null && typeof (h as Record<string, unknown>).hostId === "string")
      : [];
    const activeHostId =
      typeof parsed.activeHostId === "string" && hosts.some((h) => h.hostId === parsed.activeHostId) ? parsed.activeHostId : (hosts[0]?.hostId ?? null);
    return { activeHostId, hosts };
  } catch {
    return EMPTY_STATE;
  }
}

function mergeUrls(a: readonly string[], b: readonly string[]): string[] {
  const out: string[] = [];
  for (const u of [...b, ...a]) {
    if (u && !out.includes(u)) out.push(u);
  }
  return out.slice(0, 8);
}

export function createHostStore(adapter: HostStorageAdapter = defaultHostStorageAdapter) {
  const writeState = async (state: HostsFileState): Promise<HostsFileState> => {
    await adapter.writeHostsJson(JSON.stringify(state));
    return state;
  };

  return {
    async load(): Promise<HostsFileState> {
      return parseState(await adapter.readHostsJson());
    },

    async saveHost(profile: HostProfile, token?: string): Promise<HostsFileState> {
      const cur = await this.load();
      if (token) await adapter.setToken(profile.hostId, token);
      const existing = cur.hosts.find((h) => h.hostId === profile.hostId);
      const mergedTunnel = profile.tunnelUrl ?? existing?.tunnelUrl;
      const merged: HostProfile = existing
        ? {
            ...existing,
            ...profile,
            lanUrls: mergeUrls(existing.lanUrls, profile.lanUrls),
            ...(mergedTunnel !== undefined ? { tunnelUrl: mergedTunnel } : {}),
          }
        : profile;
      const rest = cur.hosts.filter((h) => h.hostId !== profile.hostId);
      return await writeState({ activeHostId: merged.hostId, hosts: [merged, ...rest] });
    },

    async updateHostMetadata(hostId: string, patch: Partial<HostProfile>): Promise<HostsFileState> {
      const cur = await this.load();
      const idx = cur.hosts.findIndex((h) => h.hostId === hostId);
      if (idx < 0) return cur;
      const prev = cur.hosts[idx];
      if (!prev) return cur;
      const nextHost: HostProfile = {
        ...prev,
        ...patch,
        hostId: prev.hostId,
        lanUrls: patch.lanUrls ? mergeUrls(prev.lanUrls, patch.lanUrls) : prev.lanUrls,
      };
      const hosts = [...cur.hosts];
      hosts[idx] = nextHost;
      return await writeState({ activeHostId: cur.activeHostId, hosts });
    },

    async setActiveHost(hostId: string | null): Promise<HostsFileState> {
      const cur = await this.load();
      const valid = hostId && cur.hosts.some((h) => h.hostId === hostId) ? hostId : null;
      return await writeState({ activeHostId: valid, hosts: cur.hosts });
    },

    async getToken(hostId: string): Promise<string | null> {
      return await adapter.getToken(hostId);
    },

    async removeHost(hostId: string): Promise<HostsFileState> {
      const cur = await this.load();
      await adapter.deleteToken(hostId);
      if (adapter.purgeHostCache) await adapter.purgeHostCache(hostId);
      const hosts = cur.hosts.filter((h) => h.hostId !== hostId);
      const activeHostId = cur.activeHostId === hostId ? (hosts[0]?.hostId ?? null) : cur.activeHostId;
      return await writeState({ activeHostId, hosts });
    },
  };
}

export const hostStore = createHostStore();

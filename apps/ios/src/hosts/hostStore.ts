import { invokeNative, invokeVoid, isTauri } from "../native/ipc";
import type { HostProfile } from "./types";

export type HostsFileState = {
  activeHostId: string | null;
  connectedHostIds: string[];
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

const EMPTY_STATE: HostsFileState = { activeHostId: null, connectedHostIds: [], hosts: [] };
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

function dedupeIds(ids: readonly unknown[], validHosts: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id === "string" && validHosts.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function parseState(raw: string | null): HostsFileState {
  if (!raw) return EMPTY_STATE;
  try {
    const parsed = JSON.parse(raw) as { activeHostId?: unknown; connectedHostIds?: unknown; hosts?: unknown };
    const hosts = Array.isArray(parsed.hosts)
      ? parsed.hosts.filter((h): h is HostProfile => typeof h === "object" && h !== null && typeof (h as Record<string, unknown>).hostId === "string")
      : [];
    const valid = new Set(hosts.map((h) => h.hostId));
    const activeHostId = typeof parsed.activeHostId === "string" && valid.has(parsed.activeHostId) ? parsed.activeHostId : (hosts[0]?.hostId ?? null);
    const connectedHostIds = Array.isArray(parsed.connectedHostIds) ? dedupeIds(parsed.connectedHostIds, valid) : activeHostId ? [activeHostId] : [];
    return { activeHostId, connectedHostIds, hosts };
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

    async saveHost(profile: HostProfile, token?: string, opts?: { connect?: boolean }): Promise<HostsFileState> {
      const cur = await this.load();
      if (token) await adapter.setToken(profile.hostId, token);
      const existing = cur.hosts.find((h) => h.hostId === profile.hostId);
      const mergedTunnel = profile.tunnelUrl ?? existing?.tunnelUrl;
      const mergedNickname = profile.nickname ?? existing?.nickname;
      const merged: HostProfile = existing
        ? {
            ...existing,
            ...profile,
            lanUrls: mergeUrls(existing.lanUrls, profile.lanUrls),
            ...(mergedTunnel !== undefined ? { tunnelUrl: mergedTunnel } : {}),
            ...(mergedNickname !== undefined ? { nickname: mergedNickname } : {}),
          }
        : profile;
      const rest = cur.hosts.filter((h) => h.hostId !== profile.hostId);
      const shouldConnect = opts?.connect !== false;
      const connectedHostIds = shouldConnect
        ? cur.connectedHostIds.includes(merged.hostId)
          ? cur.connectedHostIds
          : [...cur.connectedHostIds, merged.hostId]
        : cur.connectedHostIds;
      return await writeState({ activeHostId: merged.hostId, connectedHostIds, hosts: [merged, ...rest] });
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
      if ("nickname" in patch && !patch.nickname) {
        delete nextHost.nickname;
      }
      const hosts = [...cur.hosts];
      hosts[idx] = nextHost;
      return await writeState({ activeHostId: cur.activeHostId, connectedHostIds: cur.connectedHostIds, hosts });
    },

    async setActiveHost(hostId: string | null): Promise<HostsFileState> {
      const cur = await this.load();
      const valid = hostId && cur.hosts.some((h) => h.hostId === hostId) ? hostId : null;
      return await writeState({ activeHostId: valid, connectedHostIds: cur.connectedHostIds, hosts: cur.hosts });
    },

    async connectHost(hostId: string): Promise<HostsFileState> {
      const cur = await this.load();
      if (!cur.hosts.some((h) => h.hostId === hostId)) return cur;
      const connectedHostIds = cur.connectedHostIds.includes(hostId) ? cur.connectedHostIds : [...cur.connectedHostIds, hostId];
      return await writeState({ activeHostId: hostId, connectedHostIds, hosts: cur.hosts });
    },

    async disconnectHost(hostId: string): Promise<HostsFileState> {
      const cur = await this.load();
      const connectedHostIds = cur.connectedHostIds.filter((id) => id !== hostId);
      const activeHostId = cur.activeHostId === hostId ? (connectedHostIds[0] ?? null) : cur.activeHostId;
      return await writeState({ activeHostId, connectedHostIds, hosts: cur.hosts });
    },

    async setConnectedHosts(hostIds: readonly string[], activeHostId?: string | null): Promise<HostsFileState> {
      const cur = await this.load();
      const valid = new Set(cur.hosts.map((h) => h.hostId));
      const connectedHostIds = dedupeIds(hostIds, valid);
      const resolvedActive =
        activeHostId && valid.has(activeHostId)
          ? activeHostId
          : cur.activeHostId && connectedHostIds.includes(cur.activeHostId)
            ? cur.activeHostId
            : (connectedHostIds[0] ?? null);
      return await writeState({ activeHostId: resolvedActive, connectedHostIds, hosts: cur.hosts });
    },

    async getToken(hostId: string): Promise<string | null> {
      return await adapter.getToken(hostId);
    },

    async removeHost(hostId: string): Promise<HostsFileState> {
      const cur = await this.load();
      await adapter.deleteToken(hostId);
      if (adapter.purgeHostCache) await adapter.purgeHostCache(hostId);
      const hosts = cur.hosts.filter((h) => h.hostId !== hostId);
      const connectedHostIds = cur.connectedHostIds.filter((id) => id !== hostId);
      const activeHostId = cur.activeHostId === hostId ? (connectedHostIds[0] ?? hosts[0]?.hostId ?? null) : cur.activeHostId;
      return await writeState({ activeHostId, connectedHostIds, hosts });
    },
  };
}

export const hostStore = createHostStore();

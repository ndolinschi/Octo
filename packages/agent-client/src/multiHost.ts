import { BridgeError, type Bridge, type HealthResponse, type SubscribeHandlers } from "./client";
import type {
  Agent,
  BridgeConfig,
  BridgeEvent,
  Plugin,
  PluginAgent,
  PluginLanguageServer,
  Project,
  ProjectInput,
  ProjectSummary,
  ProvidersResponse,
  RequestHit,
  UsageParams,
  UsageReport,
} from "./types";
import type { AllSessionsParams, GlobalSession, ProjectSessionDetail } from "./typesSessions";

const SCOPED_PREFIX = "h~";

function escapeHostSegment(hostId: string): string {
  return hostId.replace(/%/g, "%25").replace(/~/g, "%7E");
}

function unescapeHostSegment(segment: string): string {
  return segment.replace(/%(?:7E|25)/gi, (match) => (match.toUpperCase() === "%7E" ? "~" : "%"));
}

/**
 * Bijective, collision-free scoped project ID (`h~<escapedHostId>~<rawProjectId>`).
 * Never uses NUL bytes (reserved for `packages/ui/src/lib/files.ts`).
 */
export function encodeHostProjectId(hostId: string, rawProjectId: string): string {
  return `${SCOPED_PREFIX}${escapeHostSegment(hostId)}~${rawProjectId}`;
}

/**
 * Extracts `{ hostId, projectId }` from a host-scoped project ID, or returns `null` when unscoped.
 */
export function decodeHostProjectId(scopedId: string): { hostId: string; projectId: string } | null {
  if (!scopedId.startsWith(SCOPED_PREFIX)) return null;
  const sep = scopedId.indexOf("~", SCOPED_PREFIX.length);
  if (sep <= SCOPED_PREFIX.length) return null;
  return {
    hostId: unescapeHostSegment(scopedId.slice(SCOPED_PREFIX.length, sep)),
    projectId: scopedId.slice(sep + 1),
  };
}

/** Returns the owning `hostId` for a scoped project ID, or `null` when unscoped. */
export function hostIdOfProject(scopedId: string): string | null {
  return decodeHostProjectId(scopedId)?.hostId ?? null;
}

/**
 * Assigns distinct sidebar/UI display names across connected computers.
 * First `"Mac"` stays `"Mac"`; second `"Mac"` becomes `"Mac 2"`, third `"Mac 3"`, etc.
 * Custom nicknames take precedence over the host-reported name.
 */
export type HostLabelInput = {
  hostId: string;
  name: string;
  nickname?: string | undefined;
};

export function disambiguateHostNames(hosts: readonly HostLabelInput[]): Map<string, string> {
  const counts = new Map<string, number>();
  const out = new Map<string, string>();
  for (const h of hosts) {
    const base = h.nickname?.trim() || h.name.trim() || "Computer";
    const key = base.toLowerCase();
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    out.set(h.hostId, n === 1 ? base : `${base} ${n}`);
  }
  return out;
}

export type MultiHostEntry = {
  hostId: string;
  name: string;
  bridge: Bridge;
  offlineOnly?: boolean;
};

export type MultiHostBridgeOptions = {
  initialHosts?: readonly MultiHostEntry[];
  onHostHealth?: (hostId: string, ok: boolean, error?: unknown) => void;
};

export type MultiHostController = {
  bridge: Bridge;
  setHosts(entries: readonly MultiHostEntry[]): void;
  getHosts(): readonly MultiHostEntry[];
  subscribeHosts(listener: () => void): () => void;
  setActiveHostId(hostId: string | null): void;
  getActiveHostId(): string | null;
  getHostEntry(hostId: string): MultiHostEntry | undefined;
  dispose(): void;
};

const GLOBAL_METHODS = new Set<string>([
  "health",
  "clockOffset",
  "getConfig",
  "listProjects",
  "createProject",
  "listPlugins",
  "getUsage",
  "getLimits",
  "getSettings",
  "putSettings",
  "listProviders",
  "refreshProviderModels",
  "recheckProvider",
  "setProviderCustomModels",
  "setProviderPrefs",
  "addAgentAccount",
  "removeAgentAccount",
  "renameAgentAccount",
  "startAgentLogin",
  "listDirs",
  "recentFolders",
  "pickFolder",
  "getDiagnostics",
  "remoteAccess",
  "searchRequests",
  "listAllSessions",
  "deleteAllSessions",
  "listImportableSessions",
  "bots",
  "extensions",
  "modes",
]);

type ActiveSub = {
  close(): void;
  notifyDisconnect(): void;
};

function rewriteProjectEvent(scopedProjectId: string, ev: BridgeEvent): BridgeEvent {
  switch (ev.type) {
    case "project.updated":
      return { ...ev, project: { ...ev.project, id: scopedProjectId } };
    case "agent.created":
    case "agent.updated":
      return { ...ev, agent: { ...ev.agent, project_id: scopedProjectId } };
    case "slash_commands.updated":
    case "conversation.cleared":
    case "context.updated":
      return { ...ev, project_id: scopedProjectId };
    default:
      return ev;
  }
}

function mergePlugins(lists: readonly (readonly Plugin[])[]): Plugin[] {
  const byName = new Map<string, Plugin>();
  for (const list of lists) {
    for (const p of list) {
      const prev = byName.get(p.name);
      if (!prev) {
        byName.set(p.name, p);
        continue;
      }
      const lsMap = new Map<string, PluginLanguageServer>();
      for (const ls of prev.language_servers) lsMap.set(ls.id, ls);
      for (const ls of p.language_servers) if (!lsMap.has(ls.id)) lsMap.set(ls.id, ls);

      const agentMap = new Map<string, PluginAgent>();
      for (const a of prev.agents) agentMap.set(a.id, a);
      for (const a of p.agents) if (!agentMap.has(a.id)) agentMap.set(a.id, a);

      byName.set(p.name, {
        ...prev,
        language_servers: [...lsMap.values()],
        agents: [...agentMap.values()],
        errors: prev.errors.length ? prev.errors : p.errors,
      });
    }
  }
  return [...byName.values()];
}

const byActivityDesc = (a: GlobalSession, b: GlobalSession): number =>
  a.last_activity_at < b.last_activity_at ? 1 : a.last_activity_at > b.last_activity_at ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function toThrownError(err: unknown, fallback: string): Error {
  return err instanceof Error ? err : new Error(typeof err === "string" ? err : fallback);
}

/**
 * Creates a stable `Bridge` facade over zero or more per-computer `Bridge` instances.
 * The returned `bridge` object identity never changes across host joins, reconnects, or disconnects,
 * preserving active project subscriptions, LRU snapshots, and open tabs for unaffected computers.
 */
export function createMultiHostBridge(opts: MultiHostBridgeOptions = {}): MultiHostController {
  let entries: MultiHostEntry[] = [...(opts.initialHosts ?? [])];
  let byId = new Map<string, MultiHostEntry>(entries.map((e) => [e.hostId, e]));
  let activeHostId: string | null = entries[0]?.hostId ?? null;
  const activeSubs = new Map<string, Set<ActiveSub>>();
  const hostListeners = new Set<() => void>();
  const notifyHosts = () => {
    for (const listener of [...hostListeners]) listener();
  };

  const activeOrFirst = (): MultiHostEntry | undefined => {
    if (activeHostId) {
      const hit = byId.get(activeHostId);
      if (hit) return hit;
    }
    return entries.find((e) => !e.offlineOnly) ?? entries[0];
  };

  const resolveHost = (scopedProjectId: string): { entry: MultiHostEntry; rawProjectId: string } => {
    const decoded = decodeHostProjectId(scopedProjectId);
    if (decoded) {
      const entry = byId.get(decoded.hostId);
      if (!entry) {
        throw new BridgeError(404, "host_disconnected", "This computer is no longer connected.");
      }
      return { entry, rawProjectId: decoded.projectId };
    }
    const fallback = activeOrFirst();
    if (!fallback) {
      throw new BridgeError(404, "host_disconnected", "No computers connected.");
    }
    return { entry: fallback, rawProjectId: scopedProjectId };
  };

  const orderedEntriesForGlobal = (): MultiHostEntry[] => {
    const active = activeOrFirst();
    if (!active) return [];
    return [active, ...entries.filter((e) => e.hostId !== active.hostId)];
  };

  const core: Partial<Bridge> = {
    async health(): Promise<HealthResponse> {
      if (entries.length === 0) {
        throw new BridgeError(503, "no_hosts", "No computers connected.");
      }
      const snapshot = [...entries];
      const settled = await Promise.allSettled(snapshot.map((e) => e.bridge.health()));
      let activeOk: HealthResponse | null = null;
      let firstOk: HealthResponse | null = null;
      let activeErr: unknown = null;
      let firstErr: unknown = null;
      let hasErr = false;

      for (let i = 0; i < snapshot.length; i++) {
        const entry = snapshot[i];
        const res = settled[i];
        if (!entry || !res) continue;
        if (res.status === "fulfilled") {
          opts.onHostHealth?.(entry.hostId, true);
          if (entry.hostId === activeHostId) activeOk = res.value;
          firstOk ??= res.value;
        } else {
          opts.onHostHealth?.(entry.hostId, false, res.reason);
          if (entry.hostId === activeHostId) activeErr = res.reason;
          if (!hasErr) {
            firstErr = res.reason;
            hasErr = true;
          }
        }
      }
      if (activeOk) return activeOk;
      if (firstOk) return firstOk;
      throw toThrownError(activeErr ?? firstErr, "All computers offline.");
    },

    clockOffset(): number {
      return activeOrFirst()?.bridge.clockOffset?.() ?? 0;
    },

    async getConfig(): Promise<BridgeConfig> {
      const order = orderedEntriesForGlobal();
      if (order.length === 0) throw new BridgeError(503, "no_hosts", "No computers connected.");
      let lastErr: unknown;
      for (const entry of order) {
        try {
          return await entry.bridge.getConfig();
        } catch (err) {
          lastErr = err;
        }
      }
      throw toThrownError(lastErr, "Could not load config.");
    },

    async listProviders(): Promise<ProvidersResponse> {
      const order = orderedEntriesForGlobal().filter((e) => typeof e.bridge.listProviders === "function");
      if (order.length === 0) throw new BridgeError(404, "not_found", "Providers endpoint unavailable.");
      let lastErr: unknown;
      for (const entry of order) {
        const fn = entry.bridge.listProviders;
        if (!fn) continue;
        try {
          return await fn.call(entry.bridge);
        } catch (err) {
          lastErr = err;
        }
      }
      throw toThrownError(lastErr, "Could not load providers.");
    },

    async listProjects(): Promise<ProjectSummary[]> {
      if (entries.length === 0) return [];
      const snapshot = [...entries];
      const settled = await Promise.allSettled(snapshot.map((e) => e.bridge.listProjects()));
      const out: ProjectSummary[] = [];
      let anySuccess = false;
      let firstErr: unknown;
      for (let i = 0; i < snapshot.length; i++) {
        const entry = snapshot[i];
        const res = settled[i];
        if (!entry || !res) continue;
        if (res.status === "fulfilled") {
          anySuccess = true;
          for (const p of res.value) {
            out.push({ ...p, id: encodeHostProjectId(entry.hostId, p.id) });
          }
        } else {
          firstErr ??= res.reason;
        }
      }
      if (!anySuccess && firstErr !== undefined) throw toThrownError(firstErr, "Failed to list projects.");
      return out;
    },

    async createProject(input: ProjectInput): Promise<Project> {
      const entry = activeOrFirst();
      if (!entry) throw new BridgeError(503, "no_hosts", "No computers connected.");
      const created = await entry.bridge.createProject(input);
      return { ...created, id: encodeHostProjectId(entry.hostId, created.id) };
    },

    async getProject(scopedId: string): Promise<Project> {
      const { entry, rawProjectId } = resolveHost(scopedId);
      const proj = await entry.bridge.getProject(rawProjectId);
      return { ...proj, id: scopedId };
    },

    async updateProject(scopedId: string, patch: Partial<ProjectInput>): Promise<Project> {
      const { entry, rawProjectId } = resolveHost(scopedId);
      const proj = await entry.bridge.updateProject(rawProjectId, patch);
      return { ...proj, id: scopedId };
    },

    async listAgents(scopedId: string): Promise<Agent[]> {
      const { entry, rawProjectId } = resolveHost(scopedId);
      const list = await entry.bridge.listAgents(rawProjectId);
      return list.map((a) => ({ ...a, project_id: scopedId }));
    },

    async getAgent(scopedId: string, agentId: string): Promise<Agent> {
      const { entry, rawProjectId } = resolveHost(scopedId);
      const agent = await entry.bridge.getAgent(rawProjectId, agentId);
      return { ...agent, project_id: scopedId };
    },

    async getSession(scopedId: string, sessionId: string): Promise<ProjectSessionDetail> {
      const { entry, rawProjectId } = resolveHost(scopedId);
      if (!entry.bridge.getSession) {
        throw new BridgeError(501, "unsupported", "Sessions are unavailable on this computer.");
      }
      const detail = await entry.bridge.getSession(rawProjectId, sessionId);
      return detail.agent ? { ...detail, agent: { ...detail.agent, project_id: scopedId } } : detail;
    },

    async listAllSessions(params?: AllSessionsParams): Promise<GlobalSession[]> {
      if (entries.length === 0) return [];
      const snapshot = [...entries];
      const settled = await Promise.allSettled(snapshot.map((e) => e.bridge.listAllSessions(params)));
      const out: GlobalSession[] = [];
      let anySuccess = false;
      let firstErr: unknown;
      for (let i = 0; i < snapshot.length; i++) {
        const entry = snapshot[i];
        const res = settled[i];
        if (!entry || !res) continue;
        if (res.status === "fulfilled") {
          anySuccess = true;
          for (const s of res.value) {
            out.push({ ...s, project_id: encodeHostProjectId(entry.hostId, s.project_id) });
          }
        } else {
          firstErr ??= res.reason;
        }
      }
      if (!anySuccess && firstErr !== undefined) throw toThrownError(firstErr, "Failed to list sessions.");
      out.sort(byActivityDesc);
      return params?.limit && params.limit > 0 ? out.slice(0, params.limit) : out;
    },

    async searchRequests(query: string, limit?: number): Promise<RequestHit[]> {
      const snapshot = entries.filter((e) => typeof e.bridge.searchRequests === "function");
      if (snapshot.length === 0) return [];
      const settled = await Promise.allSettled(
        snapshot.map(async (e) => {
          const hits = await (e.bridge.searchRequests?.(query, limit) ?? Promise.resolve([]));
          return hits.map((h) => ({ ...h, project_id: encodeHostProjectId(e.hostId, h.project_id) }));
        }),
      );
      const out: RequestHit[] = [];
      for (const res of settled) {
        if (res.status === "fulfilled") out.push(...res.value);
      }
      out.sort((a, b) => b.date.localeCompare(a.date));
      return limit && limit > 0 ? out.slice(0, limit) : out;
    },

    async listPlugins(): Promise<Plugin[]> {
      if (entries.length === 0) return [];
      const settled = await Promise.allSettled(entries.map((e) => e.bridge.listPlugins()));
      const lists: Plugin[][] = [];
      let firstErr: unknown;
      for (const res of settled) {
        if (res.status === "fulfilled") lists.push(res.value);
        else firstErr ??= res.reason;
      }
      if (lists.length === 0 && firstErr !== undefined) throw toThrownError(firstErr, "Failed to list plugins.");
      return mergePlugins(lists);
    },

    async getUsage(params?: UsageParams): Promise<UsageReport> {
      if (params?.project) {
        const { entry, rawProjectId } = resolveHost(params.project);
        const report = await entry.bridge.getUsage({ ...params, project: rawProjectId });
        if (params.group === "project") {
          return {
            ...report,
            buckets: report.buckets.map((b) => ({ ...b, key: encodeHostProjectId(entry.hostId, b.key) })),
          };
        }
        return report;
      }
      const entry = activeOrFirst();
      if (!entry) throw new BridgeError(503, "no_hosts", "No computers connected.");
      const report = await entry.bridge.getUsage(params);
      if (params?.group === "project") {
        return {
          ...report,
          buckets: report.buckets.map((b) => ({ ...b, key: encodeHostProjectId(entry.hostId, b.key) })),
        };
      }
      return report;
    },

    subscribe(scopedId: string, handlers: SubscribeHandlers): () => void {
      let decodedHostId: string;
      let rawProjectId: string;
      try {
        const resolved = resolveHost(scopedId);
        decodedHostId = resolved.entry.hostId;
        rawProjectId = resolved.rawProjectId;
      } catch (err) {
        handlers.onError?.(err);
        return () => undefined;
      }
      const entry = byId.get(decodedHostId);
      if (!entry) {
        handlers.onError?.(new BridgeError(404, "host_disconnected", "This computer is no longer connected."));
        return () => undefined;
      }
      let closed = false;
      const innerUnsub = entry.bridge.subscribe(rawProjectId, {
        onEvent: (ev) => {
          if (!closed) handlers.onEvent(rewriteProjectEvent(scopedId, ev));
        },
        ...(handlers.onOpen
          ? {
              onOpen: () => {
                if (!closed) handlers.onOpen?.();
              },
            }
          : {}),
        ...(handlers.onError
          ? {
              onError: (err) => {
                if (!closed) handlers.onError?.(err);
              },
            }
          : {}),
      });

      const subHandle: ActiveSub = {
        close: () => {
          if (closed) return;
          closed = true;
          innerUnsub();
          activeSubs.get(decodedHostId)?.delete(subHandle);
        },
        notifyDisconnect: () => {
          if (closed) return;
          closed = true;
          innerUnsub();
          activeSubs.get(decodedHostId)?.delete(subHandle);
          handlers.onError?.(new BridgeError(404, "host_disconnected", "This computer reconnected or disconnected."));
        },
      };
      let set = activeSubs.get(decodedHostId);
      if (!set) {
        set = new Set();
        activeSubs.set(decodedHostId, set);
      }
      set.add(subHandle);
      return () => subHandle.close();
    },
  };

  const bridge = new Proxy(core as Bridge, {
    // `sessionBridge` spreads this bridge: the forwarded methods must show as keys, or a session loses getChange and the like.
    ownKeys(target) {
      return [...new Set([...Reflect.ownKeys(target), ...entries.flatMap((e) => Object.keys(e.bridge))])];
    },
    // `fileBytesReader` asks with `in`.
    has(target, prop) {
      return Reflect.has(target, prop) || entries.some((e) => prop in e.bridge);
    },
    getOwnPropertyDescriptor(target, prop) {
      const own = Reflect.getOwnPropertyDescriptor(target, prop);
      if (own || !entries.some((e) => Object.prototype.hasOwnProperty.call(e.bridge, prop))) return own;
      return { configurable: true, enumerable: true, value: undefined };
    },
    get(target, prop, receiver) {
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver) as unknown;
      }
      if (Object.prototype.hasOwnProperty.call(target, prop)) {
        return Reflect.get(target, prop, receiver) as unknown;
      }
      if (GLOBAL_METHODS.has(prop)) {
        const entry = activeOrFirst();
        if (!entry) return undefined;
        const val = Reflect.get(entry.bridge, prop) as unknown;
        return typeof val === "function" ? (val as (...args: unknown[]) => unknown).bind(entry.bridge) : val;
      }
      const hasProjectMethod = entries.some((e) => typeof (Reflect.get(e.bridge, prop) as unknown) === "function");
      if (!hasProjectMethod) {
        const entry = activeOrFirst();
        if (!entry) return undefined;
        const val = Reflect.get(entry.bridge, prop) as unknown;
        return typeof val === "function" ? (val as (...args: unknown[]) => unknown).bind(entry.bridge) : val;
      }
      const isSyncUrl = prop.endsWith("Url");
      return (scopedProjectId: string, ...args: unknown[]): unknown => {
        try {
          const { entry, rawProjectId } = resolveHost(scopedProjectId);
          const fn = Reflect.get(entry.bridge, prop) as unknown;
          if (typeof fn !== "function") {
            const unsupported = new BridgeError(501, "unsupported", `Operation '${prop}' is unavailable on ${entry.name}.`);
            return isSyncUrl ? "" : Promise.reject(unsupported);
          }
          return Reflect.apply(fn, entry.bridge, [rawProjectId, ...args]);
        } catch (err) {
          if (isSyncUrl) return "";
          return Promise.reject(toThrownError(err, `Bridge operation '${prop}' failed.`));
        }
      };
    },
  });

  return {
    bridge,
    setHosts(nextEntries: readonly MultiHostEntry[]) {
      const prevById = byId;
      entries = [...nextEntries];
      byId = new Map(entries.map((e) => [e.hostId, e]));

      // Close/notify active streams on removed hosts or hosts whose underlying bridge instance swapped.
      for (const [hostId, subs] of [...activeSubs.entries()]) {
        const prev = prevById.get(hostId);
        const next = byId.get(hostId);
        if (!next || (prev && prev.bridge !== next.bridge)) {
          for (const sub of [...subs]) sub.notifyDisconnect();
        }
      }

      if (activeHostId && prevById.has(activeHostId) && !byId.has(activeHostId)) {
        activeHostId = entries[0]?.hostId ?? null;
      } else if (!activeHostId && entries.length > 0) {
        activeHostId = entries[0]?.hostId ?? null;
      }
      notifyHosts();
    },
    getHosts() {
      return entries;
    },
    subscribeHosts(listener: () => void) {
      hostListeners.add(listener);
      return () => {
        hostListeners.delete(listener);
      };
    },
    setActiveHostId(hostId: string | null) {
      activeHostId = hostId ?? entries[0]?.hostId ?? null;
    },
    getActiveHostId() {
      return activeHostId;
    },
    getHostEntry(hostId: string) {
      return byId.get(hostId);
    },
    dispose() {
      for (const subs of [...activeSubs.values()]) {
        for (const sub of [...subs]) sub.close();
      }
      activeSubs.clear();
      entries = [];
      byId.clear();
      activeHostId = null;
      notifyHosts();
    },
  };
}

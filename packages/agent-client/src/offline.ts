import type { Bridge } from "./client";

export type CachedSnapshot<T = unknown> = {
  data: T;
  cachedAt: string;
};

export type CacheStats = {
  entryCount: number;
  totalBytes: number;
  maxBytes: number;
};

export type OfflineSnapshotBanner = {
  cachedAt: string;
  hostName: string;
};

export type OfflineCacheAdapter = {
  put(hostId: string, cacheKey: string, payloadBytes: Uint8Array, cachedAt: string): Promise<void>;
  get(hostId: string, cacheKey: string): Promise<{ payloadBytes: Uint8Array; cachedAt: string } | null>;
  purgeHost(hostId: string): Promise<number>;
  stats(): Promise<CacheStats>;
};

export type OfflineCache = {
  putJson(hostId: string, cacheKey: string, value: unknown, cachedAt?: string): Promise<string>;
  getJson<T>(hostId: string, cacheKey: string): Promise<CachedSnapshot<T> | null>;
  purgeHost(hostId: string): Promise<number>;
  stats(): Promise<CacheStats>;
};

type MinimalStorage = {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

type MinimalIDBRequest<T = unknown> = {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
};

type MinimalIDBOpenRequest = MinimalIDBRequest<MinimalIDBDatabase> & {
  onupgradeneeded: (() => void) | null;
};

type MinimalIDBCursor = {
  value: unknown;
  delete(): MinimalIDBRequest;
  continue(): void;
};

type MinimalIDBIndex = {
  openCursor(query?: unknown): MinimalIDBRequest<MinimalIDBCursor | null>;
};

type MinimalIDBObjectStore = {
  createIndex(name: string, keyPath: string, opts?: { unique?: boolean }): unknown;
  index(name: string): MinimalIDBIndex;
  get(key: string): MinimalIDBRequest;
  put(value: unknown): MinimalIDBRequest;
  delete(key: string): MinimalIDBRequest;
  openCursor(): MinimalIDBRequest<MinimalIDBCursor | null>;
};

type MinimalIDBTransaction = {
  objectStore(name: string): MinimalIDBObjectStore;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
};

type MinimalIDBDatabase = {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, opts: { keyPath: string }): MinimalIDBObjectStore;
  transaction(storeNames: string, mode: "readonly" | "readwrite"): MinimalIDBTransaction;
};

type MinimalIDBFactory = {
  open(name: string, version?: number): MinimalIDBOpenRequest;
};

type TextEncoderCtor = new () => { encode(input: string): Uint8Array };
type TextDecoderCtor = new () => { decode(input: Uint8Array): string };

function runtimeGlobal(): {
  localStorage?: MinimalStorage;
  indexedDB?: MinimalIDBFactory;
  TextEncoder?: TextEncoderCtor;
  TextDecoder?: TextDecoderCtor;
} {
  return globalThis as unknown as {
    localStorage?: MinimalStorage;
    indexedDB?: MinimalIDBFactory;
    TextEncoder?: TextEncoderCtor;
    TextDecoder?: TextDecoderCtor;
  };
}

export function encodeUtf8(text: string): Uint8Array {
  const Ctor = runtimeGlobal().TextEncoder;
  if (Ctor) return new Ctor().encode(text);
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const lo = text.charCodeAt(i + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      }
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(bytes);
}

export function decodeUtf8(bytes: Uint8Array): string {
  const Ctor = runtimeGlobal().TextDecoder;
  if (Ctor) return new Ctor().decode(bytes);
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      const b1 = bytes[i + 1] ?? 0;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      i += 3;
    } else {
      const b1 = bytes[i + 1] ?? 0;
      const b2 = bytes[i + 2] ?? 0;
      const b3 = bytes[i + 3] ?? 0;
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      i += 4;
    }
  }
  return out;
}

export function createOfflineCache(adapter: OfflineCacheAdapter): OfflineCache {
  return {
    async putJson(hostId: string, cacheKey: string, value: unknown, cachedAt = new Date().toISOString()): Promise<string> {
      const bytes = encodeUtf8(JSON.stringify(value));
      await adapter.put(hostId, cacheKey, bytes, cachedAt);
      return cachedAt;
    },

    async getJson<T>(hostId: string, cacheKey: string): Promise<CachedSnapshot<T> | null> {
      const entry = await adapter.get(hostId, cacheKey);
      if (!entry) return null;
      try {
        const parsed = JSON.parse(decodeUtf8(entry.payloadBytes)) as T;
        return { data: parsed, cachedAt: entry.cachedAt };
      } catch {
        return null;
      }
    },

    async purgeHost(hostId: string): Promise<number> {
      return await adapter.purgeHost(hostId);
    },

    async stats(): Promise<CacheStats> {
      return await adapter.stats();
    },
  };
}

type StoredSnapshotRow = {
  id: string;
  hostId: string;
  cacheKey: string;
  payloadText: string;
  cachedAt: string;
  sizeBytes: number;
  lastAccessMs: number;
};

function idbRowId(hostId: string, cacheKey: string): string {
  return `${encodeURIComponent(hostId)}::${cacheKey}`;
}

function idbReq<T>(req: MinimalIDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error instanceof Error ? req.error : new Error("IndexedDB request failed"));
  });
}

function idbTxDone(tx: MinimalIDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(new Error("IndexedDB transaction aborted"));
  });
}

function listStorageKeys(storage: MinimalStorage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null) keys.push(k);
  }
  return keys;
}

export function createBrowserOfflineCache(opts?: { dbName?: string; maxBytes?: number; storagePrefix?: string }): OfflineCache {
  const dbName = opts?.dbName ?? "octo-offline-cache-v1";
  const maxBytes = opts?.maxBytes ?? 25 * 1024 * 1024;
  const storagePrefix = opts?.storagePrefix ?? "octo.cache.v1.";
  const storeName = "snapshots";

  let dbPromise: Promise<MinimalIDBDatabase | null> | null = null;

  const openDb = (): Promise<MinimalIDBDatabase | null> => {
    if (dbPromise) return dbPromise;
    const factory = runtimeGlobal().indexedDB;
    if (!factory) {
      dbPromise = Promise.resolve(null);
      return dbPromise;
    }
    dbPromise = new Promise((resolve) => {
      try {
        const req = factory.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(storeName)) {
            const store = db.createObjectStore(storeName, { keyPath: "id" });
            store.createIndex("hostId", "hostId", { unique: false });
            store.createIndex("lastAccessMs", "lastAccessMs", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return dbPromise;
  };

  const lsPut = (hostId: string, cacheKey: string, payloadBytes: Uint8Array, cachedAt: string) => {
    const storage = runtimeGlobal().localStorage;
    if (!storage) return;
    try {
      const raw = JSON.stringify({ payloadText: decodeUtf8(payloadBytes), cachedAt });
      storage.setItem(`${storagePrefix}${idbRowId(hostId, cacheKey)}`, raw);
    } catch {
      // Storage quota full or blocked; best effort.
    }
  };

  const lsGet = (hostId: string, cacheKey: string): { payloadBytes: Uint8Array; cachedAt: string } | null => {
    const storage = runtimeGlobal().localStorage;
    if (!storage) return null;
    try {
      const raw = storage.getItem(`${storagePrefix}${idbRowId(hostId, cacheKey)}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { payloadText?: unknown; cachedAt?: unknown };
      if (typeof parsed.payloadText !== "string" || typeof parsed.cachedAt !== "string") return null;
      return { payloadBytes: encodeUtf8(parsed.payloadText), cachedAt: parsed.cachedAt };
    } catch {
      return null;
    }
  };

  const lsPurgeHost = (hostId: string): number => {
    const storage = runtimeGlobal().localStorage;
    if (!storage) return 0;
    const prefix = `${storagePrefix}${encodeURIComponent(hostId)}::`;
    let count = 0;
    try {
      for (const key of listStorageKeys(storage)) {
        if (key.startsWith(prefix)) {
          storage.removeItem(key);
          count++;
        }
      }
    } catch {
      return count;
    }
    return count;
  };

  const lsStats = (): CacheStats => {
    const storage = runtimeGlobal().localStorage;
    if (!storage) return { entryCount: 0, totalBytes: 0, maxBytes };
    let entryCount = 0;
    let totalBytes = 0;
    try {
      for (const key of listStorageKeys(storage)) {
        if (!key.startsWith(storagePrefix)) continue;
        entryCount++;
        const v = storage.getItem(key);
        if (v) totalBytes += v.length * 2;
      }
    } catch {
      return { entryCount, totalBytes, maxBytes };
    }
    return { entryCount, totalBytes, maxBytes };
  };

  const trimIdb = async (db: MinimalIDBDatabase) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    const rows: { id: string; sizeBytes: number; lastAccessMs: number }[] = [];
    let total = 0;
    await new Promise<void>((resolve) => {
      const cursorReq = store.index("lastAccessMs").openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve();
          return;
        }
        const row = cursor.value as Partial<StoredSnapshotRow> | null;
        if (row && typeof row.id === "string" && typeof row.sizeBytes === "number") {
          rows.push({ id: row.id, sizeBytes: row.sizeBytes, lastAccessMs: row.lastAccessMs ?? 0 });
          total += row.sizeBytes;
        }
        cursor.continue();
      };
      cursorReq.onerror = () => resolve();
    });
    for (const r of rows) {
      if (total <= maxBytes) break;
      store.delete(r.id);
      total -= r.sizeBytes;
    }
    await idbTxDone(tx).catch(() => false);
  };

  const adapter: OfflineCacheAdapter = {
    async put(hostId, cacheKey, payloadBytes, cachedAt) {
      const db = await openDb();
      if (!db) {
        lsPut(hostId, cacheKey, payloadBytes, cachedAt);
        return;
      }
      const row: StoredSnapshotRow = {
        id: idbRowId(hostId, cacheKey),
        hostId,
        cacheKey,
        payloadText: decodeUtf8(payloadBytes),
        cachedAt,
        sizeBytes: payloadBytes.byteLength,
        lastAccessMs: Date.now(),
      };
      try {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put(row);
        await idbTxDone(tx);
        await trimIdb(db);
      } catch {
        lsPut(hostId, cacheKey, payloadBytes, cachedAt);
      }
    },

    async get(hostId, cacheKey) {
      const db = await openDb();
      if (!db) return lsGet(hostId, cacheKey);
      const id = idbRowId(hostId, cacheKey);
      try {
        const tx = db.transaction(storeName, "readwrite");
        const store = tx.objectStore(storeName);
        const raw = (await idbReq(store.get(id))) as Partial<StoredSnapshotRow> | undefined;
        if (!raw || typeof raw.payloadText !== "string" || typeof raw.cachedAt !== "string") {
          return lsGet(hostId, cacheKey);
        }
        store.put({ ...raw, lastAccessMs: Date.now() });
        void idbTxDone(tx).catch(() => false);
        return { payloadBytes: encodeUtf8(raw.payloadText), cachedAt: raw.cachedAt };
      } catch {
        return lsGet(hostId, cacheKey);
      }
    },

    async purgeHost(hostId) {
      let count = lsPurgeHost(hostId);
      const db = await openDb();
      if (!db) return count;
      try {
        const tx = db.transaction(storeName, "readwrite");
        const index = tx.objectStore(storeName).index("hostId");
        await new Promise<void>((resolve) => {
          const req = index.openCursor(hostId);
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              resolve();
              return;
            }
            count++;
            cursor.delete();
            cursor.continue();
          };
          req.onerror = () => resolve();
        });
        await idbTxDone(tx);
      } catch {
        return count;
      }
      return count;
    },

    async stats() {
      const db = await openDb();
      if (!db) return lsStats();
      try {
        const tx = db.transaction(storeName, "readonly");
        const store = tx.objectStore(storeName);
        let entryCount = 0;
        let totalBytes = 0;
        await new Promise<void>((resolve) => {
          const req = store.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              resolve();
              return;
            }
            const row = cursor.value as Partial<StoredSnapshotRow> | null;
            if (row && typeof row.sizeBytes === "number") {
              entryCount++;
              totalBytes += row.sizeBytes;
            }
            cursor.continue();
          };
          req.onerror = () => resolve();
        });
        return { entryCount, totalBytes, maxBytes };
      } catch {
        return lsStats();
      }
    },
  };

  return createOfflineCache(adapter);
}

function isHttpClientRejection(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && status < 500) return true;
  }
  return false;
}

export function createCachingBridge(opts: {
  inner: Bridge;
  hostId: string;
  hostName: string;
  cache: Pick<OfflineCache, "putJson" | "getJson">;
  onOfflineSnapshot: (snap: OfflineSnapshotBanner | null) => void;
}): Bridge {
  const { inner, hostId, hostName, cache, onOfflineSnapshot } = opts;

  async function readThrough<T>(cacheKey: string, liveCall: () => Promise<T>): Promise<T> {
    try {
      const value = await liveCall();
      onOfflineSnapshot(null);
      void cache.putJson(hostId, cacheKey, value).catch(() => false);
      return value;
    } catch (err) {
      if (isHttpClientRejection(err)) throw err;
      const snap = await cache.getJson<T>(hostId, cacheKey);
      if (snap) {
        onOfflineSnapshot({ cachedAt: snap.cachedAt, hostName });
        return snap.data;
      }
      throw err;
    }
  }

  const getNote = inner.getNote?.bind(inner);
  const listSessions = inner.listSessions?.bind(inner);
  const getSession = inner.getSession?.bind(inner);
  const getSessionTranscript = inner.getSessionTranscript?.bind(inner);
  const listChanges = inner.listChanges?.bind(inner);
  const getChange = inner.getChange?.bind(inner);
  const listPlans = inner.listPlans?.bind(inner);
  const getLatestPlan = inner.getLatestPlan?.bind(inner);
  const listProviders = inner.listProviders?.bind(inner);
  const listMemory = inner.listMemory?.bind(inner);
  const getMemoryFile = inner.getMemoryFile?.bind(inner);
  const listWorkspaces = inner.listWorkspaces?.bind(inner);
  const getModes = inner.getModes?.bind(inner);
  const getSlashCommands = inner.getSlashCommands?.bind(inner);

  const overrides: Partial<Bridge> = {
    async health() {
      const res = await inner.health();
      onOfflineSnapshot(null);
      return res;
    },
    getConfig: () => readThrough("config", () => inner.getConfig()),
    listProjects: () => readThrough("projects", () => inner.listProjects()),
    getProject: (projectId) => readThrough(`project:${projectId}`, () => inner.getProject(projectId)),
    listAgents: (projectId) => readThrough(`agents:${projectId}`, () => inner.listAgents(projectId)),
    listMessages: (projectId, agentId) => readThrough(`messages:${projectId}:${agentId}`, () => inner.listMessages(projectId, agentId)),
    getTranscript: (projectId, agentId, o) =>
      readThrough(`transcript:${projectId}:${agentId}:${o?.sessionId ?? "default"}`, () => inner.getTranscript(projectId, agentId, o)),
    listFiles: (projectId, folder, dirPath, o) =>
      readThrough(`files:${projectId}:${o?.workspaceId ?? ""}:${folder}:${dirPath}`, () => inner.listFiles(projectId, folder, dirPath, o)),
    readFile: (projectId, folder, filePath, o) =>
      readThrough(`file:${projectId}:${o?.workspaceId ?? ""}:${folder}:${filePath}`, () => inner.readFile(projectId, folder, filePath, o)),
    listNotes: (projectId) => readThrough(`notes:${projectId}`, () => inner.listNotes(projectId)),
    listPlugins: () => readThrough("plugins", () => inner.listPlugins()),
    getUsage: (params) => readThrough(`usage:${params ? JSON.stringify(params) : "default"}`, () => inner.getUsage(params)),
    listSide: (projectId) => readThrough(`side:${projectId}`, () => inner.listSide(projectId)),
    ...(getNote ? { getNote: (projectId, noteId) => readThrough(`note:${projectId}:${noteId}`, () => getNote(projectId, noteId)) } : {}),
    ...(listSessions
      ? {
          listSessions: (projectId, params) =>
            readThrough(`sessions:${projectId}:${params?.archived ? "archived" : "active"}`, () => listSessions(projectId, params)),
        }
      : {}),
    ...(getSession ? { getSession: (projectId, sessionId) => readThrough(`session:${projectId}:${sessionId}`, () => getSession(projectId, sessionId)) } : {}),
    ...(getSessionTranscript
      ? {
          getSessionTranscript: (projectId, sessionId) =>
            readThrough(`session-transcript:${projectId}:${sessionId}`, () => getSessionTranscript(projectId, sessionId)),
        }
      : {}),
    ...(listChanges
      ? {
          listChanges: (projectId, turnId, o) =>
            readThrough(`changes:${projectId}:${turnId ?? "all"}:${o?.sessionId ?? "default"}`, () => listChanges(projectId, turnId, o)),
        }
      : {}),
    ...(getChange ? { getChange: (projectId, changeId) => readThrough(`change:${projectId}:${changeId}`, () => getChange(projectId, changeId)) } : {}),
    ...(listPlans ? { listPlans: (projectId) => readThrough(`plans:${projectId}`, () => listPlans(projectId)) } : {}),
    ...(getLatestPlan ? { getLatestPlan: (projectId) => readThrough(`plan-latest:${projectId}`, () => getLatestPlan(projectId)) } : {}),
    ...(listProviders ? { listProviders: () => readThrough("providers", () => listProviders()) } : {}),
    ...(listMemory ? { listMemory: (projectId) => readThrough(`memory:${projectId}`, () => listMemory(projectId)) } : {}),
    ...(getMemoryFile
      ? { getMemoryFile: (projectId, filePath) => readThrough(`memory-file:${projectId}:${filePath}`, () => getMemoryFile(projectId, filePath)) }
      : {}),
    ...(listWorkspaces ? { listWorkspaces: (projectId) => readThrough(`workspaces:${projectId}`, () => listWorkspaces(projectId)) } : {}),
    ...(getModes ? { getModes: (projectId) => readThrough(`modes:${projectId}`, () => getModes(projectId)) } : {}),
    ...(getSlashCommands ? { getSlashCommands: (projectId) => readThrough(`slash-commands:${projectId}`, () => getSlashCommands(projectId)) } : {}),
  };

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        const fn = overrides[prop as keyof Bridge];
        if (fn !== undefined) return fn;
      }
      const val = Reflect.get(target, prop, receiver) as unknown;
      return typeof val === "function" ? (val as (...args: unknown[]) => unknown).bind(target) : val;
    },
  });
}

export type LocalScratchNote = {
  id: string;
  title: string;
  body: string;
  hostId?: string;
  projectId?: string;
  updatedAt: string;
};

export type OfflinePromptStatus = "queued" | "sending" | "sent" | "failed";

export type OfflineQueuedPrompt = {
  id: string;
  hostId: string;
  projectId: string;
  sessionId?: string;
  text: string;
  createdAt: string;
  status: OfflinePromptStatus;
  error?: string;
};

export type LocalItemsState = {
  notes: LocalScratchNote[];
  queue: OfflineQueuedPrompt[];
};

export type LocalItemsStorageAdapter = {
  readJson(): Promise<string | null>;
  writeJson(raw: string): Promise<void>;
};

const EMPTY_LOCAL_ITEMS: LocalItemsState = { notes: [], queue: [] };

export function createBrowserLocalItemsAdapter(namespace = "default"): LocalItemsStorageAdapter {
  const storageKey = `octo.localItems.v1.${namespace}`;
  return {
    async readJson() {
      const storage = runtimeGlobal().localStorage;
      if (!storage) return null;
      try {
        return storage.getItem(storageKey);
      } catch {
        return null;
      }
    },
    async writeJson(raw) {
      const storage = runtimeGlobal().localStorage;
      if (!storage) return;
      try {
        storage.setItem(storageKey, raw);
      } catch {
        // Storage unavailable or full.
      }
    },
  };
}

function makeLocalItemId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function parseLocalItems(raw: string | null): LocalItemsState {
  if (!raw) return EMPTY_LOCAL_ITEMS;
  try {
    const parsed = JSON.parse(raw) as { notes?: unknown; queue?: unknown };
    const notes = Array.isArray(parsed.notes)
      ? parsed.notes.filter((n): n is LocalScratchNote => typeof n === "object" && n !== null && typeof (n as Record<string, unknown>).id === "string")
      : [];
    const queue = Array.isArray(parsed.queue)
      ? parsed.queue.filter((q): q is OfflineQueuedPrompt => typeof q === "object" && q !== null && typeof (q as Record<string, unknown>).id === "string")
      : [];
    return { notes, queue };
  } catch {
    return EMPTY_LOCAL_ITEMS;
  }
}

export function createLocalItemsStore(adapter: LocalItemsStorageAdapter) {
  const save = async (state: LocalItemsState): Promise<LocalItemsState> => {
    await adapter.writeJson(JSON.stringify(state));
    return state;
  };

  return {
    async load(): Promise<LocalItemsState> {
      return parseLocalItems(await adapter.readJson());
    },

    async upsertNote(input: {
      id?: string | undefined;
      title: string;
      body: string;
      hostId?: string | undefined;
      projectId?: string | undefined;
    }): Promise<LocalItemsState> {
      const cur = await this.load();
      const now = new Date().toISOString();
      const id = input.id ?? makeLocalItemId("note");
      const note: LocalScratchNote = {
        id,
        title: input.title.trim() || "Untitled note",
        body: input.body,
        ...(input.hostId !== undefined ? { hostId: input.hostId } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        updatedAt: now,
      };
      const rest = cur.notes.filter((n) => n.id !== id);
      return await save({ ...cur, notes: [note, ...rest] });
    },

    async deleteNote(id: string): Promise<LocalItemsState> {
      const cur = await this.load();
      return await save({ ...cur, notes: cur.notes.filter((n) => n.id !== id) });
    },

    async enqueuePrompt(input: { hostId: string; projectId: string; sessionId?: string | undefined; text: string }): Promise<LocalItemsState> {
      const text = input.text.trim();
      if (!text) return await this.load();
      const cur = await this.load();
      const item: OfflineQueuedPrompt = {
        id: makeLocalItemId("q"),
        hostId: input.hostId,
        projectId: input.projectId,
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        text,
        createdAt: new Date().toISOString(),
        status: "queued",
      };
      return await save({ ...cur, queue: [...cur.queue, item] });
    },

    async updatePrompt(id: string, patch: { status?: OfflinePromptStatus; text?: string; error?: string | undefined }): Promise<LocalItemsState> {
      const cur = await this.load();
      const queue = cur.queue.map((q) => {
        if (q.id !== id) return q;
        const next: OfflineQueuedPrompt = {
          id: q.id,
          hostId: q.hostId,
          projectId: q.projectId,
          ...(q.sessionId !== undefined ? { sessionId: q.sessionId } : {}),
          text: patch.text ?? q.text,
          createdAt: q.createdAt,
          status: patch.status ?? q.status,
        };
        const errVal = "error" in patch ? patch.error : q.error;
        if (errVal !== undefined) next.error = errVal;
        return next;
      });
      return await save({ ...cur, queue });
    },

    async removePrompt(id: string): Promise<LocalItemsState> {
      const cur = await this.load();
      return await save({ ...cur, queue: cur.queue.filter((q) => q.id !== id) });
    },

    async flushPromptsForHost(hostId: string, sendFn: (item: OfflineQueuedPrompt) => Promise<void>): Promise<{ sentCount: number; state: LocalItemsState }> {
      let cur = await this.load();
      let sentCount = 0;
      const targets = cur.queue.filter((q) => q.hostId === hostId && q.status !== "sent");
      for (const item of targets) {
        cur = await this.updatePrompt(item.id, { status: "sending", error: undefined });
        try {
          await sendFn(item);
          sentCount++;
          cur = await this.removePrompt(item.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          cur = await this.updatePrompt(item.id, { status: "failed", error: message });
        }
      }
      return { sentCount, state: cur };
    },
  };
}

export type LocalItemsStore = ReturnType<typeof createLocalItemsStore>;

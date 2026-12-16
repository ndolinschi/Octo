import assert from "node:assert/strict";
import test from "node:test";
import type { Bridge } from "./client";
import { createBrowserOfflineCache, createCachingBridge, createLocalItemsStore, createOfflineCache, type OfflineSnapshotBanner } from "./offline";
import type { Plan, ProjectSummary, Provider } from "./types";
import type { Workspace } from "./typesSessions";

function memoryCache() {
  const rows = new Map<string, { payloadBytes: Uint8Array; cachedAt: string }>();
  return createOfflineCache({
    async put(h, k, bytes, at) {
      rows.set(`${h}:${k}`, { payloadBytes: bytes, cachedAt: at });
    },
    async get(h, k) {
      return rows.get(`${h}:${k}`) ?? null;
    },
    async purgeHost(h) {
      let removed = 0;
      for (const k of [...rows.keys()]) {
        if (k.startsWith(`${h}:`)) {
          rows.delete(k);
          removed++;
        }
      }
      return removed;
    },
    async stats() {
      return { entryCount: rows.size, totalBytes: 0, maxBytes: 1024 };
    },
  });
}

test("createCachingBridge caches read calls including extended project reads and rethrows 4xx errors", async () => {
  let online = true;
  let force401 = false;
  let force404 = false;
  const snapshots: (OfflineSnapshotBanner | null)[] = [];

  const sampleProjects: ProjectSummary[] = [
    {
      id: "p1",
      name: "Octo",
      description: "",
      status: "idle",
      folder_count: 1,
      agent_count: 0,
      created_at: "2026-12-16T00:00:00Z",
      updated_at: "2026-12-16T00:00:00Z",
    },
  ];
  const samplePlans = [{ id: "plan_1", title: "Step 1" }] as unknown as Plan[];
  const sampleProviders = [{ id: "anthropic", label: "Anthropic", state: "ready" }] as unknown as Provider[];
  const sampleWorkspaces = [{ id: "ws_1", kind: "shared" }] as unknown as Workspace[];

  const inner = {
    async health() {
      if (!online) throw new Error("network down");
      return { ok: true, version: "0.2.0" };
    },
    async listProjects() {
      if (force401) throw Object.assign(new Error("device_expired"), { status: 401 });
      if (!online) throw new Error("network down");
      return sampleProjects;
    },
    async listPlans(_pid: string) {
      if (!online) throw new Error("network down");
      return samplePlans;
    },
    async listProviders() {
      if (!online) throw new Error("network down");
      return { providers: sampleProviders, connected: 1, defaults: { orchestrator: "claude" } };
    },
    async listWorkspaces(_pid: string) {
      if (force404) throw Object.assign(new Error("not_found"), { status: 404 });
      if (!online) throw new Error("network down");
      return sampleWorkspaces;
    },
  } as unknown as Bridge;

  const cache = memoryCache();
  const bridge = createCachingBridge({
    inner,
    hostId: "host_1",
    hostName: "MacBook Pro",
    cache,
    onOfflineSnapshot: (s) => snapshots.push(s),
  });

  assert.deepEqual(await bridge.listProjects(), sampleProjects);
  assert.deepEqual(await bridge.listPlans?.("p1"), samplePlans);
  assert.equal((await bridge.listProviders?.())?.connected, 1);
  assert.deepEqual(await bridge.listWorkspaces?.("p1"), sampleWorkspaces);
  for (let i = 0; i < 4; i++) await Promise.resolve();

  online = false;
  assert.deepEqual(await bridge.listProjects(), sampleProjects);
  assert.deepEqual(await bridge.listPlans?.("p1"), samplePlans);
  assert.equal((await bridge.listProviders?.())?.connected, 1);
  assert.deepEqual(await bridge.listWorkspaces?.("p1"), sampleWorkspaces);
  assert.equal(snapshots.at(-1)?.hostName, "MacBook Pro");

  force401 = true;
  let caught401 = 0;
  try {
    await bridge.listProjects();
  } catch (err) {
    caught401 = (err as { status?: number }).status ?? 0;
  }
  assert.equal(caught401, 401);
  force401 = false;

  force404 = true;
  let caught404 = 0;
  try {
    await bridge.listWorkspaces?.("p1");
  } catch (err) {
    caught404 = (err as { status?: number }).status ?? 0;
  }
  assert.equal(caught404, 404);
});

test("createLocalItemsStore persists scratchpad notes and recovers partially failed queue flushes", async () => {
  let raw: string | null = null;
  const store = createLocalItemsStore({
    async readJson() {
      return raw;
    },
    async writeJson(next) {
      raw = next;
    },
  });

  const s1 = await store.upsertNote({ title: "Fix LAN timeout", body: "Check NWBrowser resolver", hostId: "h1" });
  assert.equal(s1.notes.length, 1);
  const noteId = s1.notes[0]?.id ?? "";

  await store.upsertNote({ id: noteId, title: "Updated note", body: "Resolved cleanly", hostId: "h1" });
  assert.equal((await store.load()).notes[0]?.title, "Updated note");

  await store.enqueuePrompt({ hostId: "h1", projectId: "p1", text: "Run tests" });
  await store.enqueuePrompt({ hostId: "h1", projectId: "p1", text: "Deploy fix" });
  await store.enqueuePrompt({ hostId: "h2", projectId: "p2", text: "Other host prompt" });

  const flushed = await store.flushPromptsForHost("h1", async (item) => {
    if (item.text === "Deploy fix") throw new Error("bridge offline");
  });

  assert.equal(flushed.sentCount, 1);
  assert.equal(flushed.state.queue.length, 2);
  const failed = flushed.state.queue.find((q) => q.text === "Deploy fix");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.error, "bridge offline");

  const afterDel = await store.deleteNote(noteId);
  assert.equal(afterDel.notes.length, 0);
});

test("createBrowserOfflineCache handles localStorage fallback and host purge cleanly", async () => {
  const store = new Map<string, string>();
  const g = globalThis as unknown as { localStorage?: unknown };
  const prev = g.localStorage;
  g.localStorage = {
    get length() {
      return store.size;
    },
    key(idx: number) {
      return [...store.keys()][idx] ?? null;
    },
    getItem(k: string) {
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      store.set(k, v);
    },
    removeItem(k: string) {
      store.delete(k);
    },
  };
  try {
    const cache = createBrowserOfflineCache({ storagePrefix: "test.cache." });
    await cache.putJson("h1", "projects", [{ id: "p1" }], "2026-12-16T00:00:00Z");
    const snap = await cache.getJson<{ id: string }[]>("h1", "projects");
    assert.deepEqual(snap, { data: [{ id: "p1" }], cachedAt: "2026-12-16T00:00:00Z" });
    assert.equal((await cache.stats()).entryCount, 1);
    assert.equal(await cache.purgeHost("h1"), 1);
    assert.equal(await cache.getJson("h1", "projects"), null);
  } finally {
    g.localStorage = prev;
  }
});

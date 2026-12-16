import assert from "node:assert/strict";
import test from "node:test";
import type { Bridge, ProjectSummary } from "@octo/agent-client";
import { createOfflineCache } from "../storage/offlineCache.ts";
import { createCachingBridge, type OfflineSnapshotBanner } from "./cachingBridge.ts";

function memoryCache() {
  const rows = new Map<string, { payloadBytes: Uint8Array; cachedAt: string }>();
  return createOfflineCache({
    async put(h, k, bytes, at) {
      rows.set(`${h}:${k}`, { payloadBytes: bytes, cachedAt: at });
    },
    async get(h, k) {
      return rows.get(`${h}:${k}`) ?? null;
    },
    async purgeHost() {
      return 0;
    },
    async stats() {
      return { entryCount: rows.size, totalBytes: 0, maxBytes: 1024 };
    },
  });
}

test("cachingBridge saves live reads, serves cached snapshots when offline, and rethrows 401/403", async () => {
  let online = true;
  let force401 = false;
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
  } as unknown as Bridge;

  const bridge = createCachingBridge({
    inner,
    hostId: "host_1",
    hostName: "MacBook Pro",
    cache: memoryCache(),
    onOfflineSnapshot: (s) => snapshots.push(s),
  });

  const live = await bridge.listProjects();
  assert.deepEqual(live, sampleProjects);
  await new Promise((r) => setTimeout(r, 10));

  online = false;
  const cached = await bridge.listProjects();
  assert.deepEqual(cached, sampleProjects);
  assert.equal(snapshots.at(-1)?.hostName, "MacBook Pro");

  force401 = true;
  let threw401 = false;
  try {
    await bridge.listProjects();
  } catch (err) {
    threw401 = (err as { status?: number }).status === 401;
  }
  assert.equal(threw401, true);
});

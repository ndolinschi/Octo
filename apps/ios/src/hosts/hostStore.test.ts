import assert from "node:assert/strict";
import test from "node:test";
import { createHostStore, type HostStorageAdapter } from "./hostStore.ts";
import type { HostProfile } from "./types.ts";

function memoryAdapter() {
  let raw: string | null = null;
  const tokens = new Map<string, string>();
  const purged: string[] = [];
  const adapter: HostStorageAdapter = {
    async readHostsJson() {
      return raw;
    },
    async writeHostsJson(next) {
      raw = next;
    },
    async setToken(id, tok) {
      tokens.set(id, tok);
    },
    async getToken(id) {
      return tokens.get(id) ?? null;
    },
    async deleteToken(id) {
      tokens.delete(id);
    },
    async purgeHostCache(id) {
      purged.push(id);
    },
  };
  return { adapter, getRaw: () => raw, tokens, purged };
}

const SAMPLE: HostProfile = {
  hostId: "host_1234",
  name: "MacBook Pro",
  lanUrls: ["http://192.168.1.20:8799"],
  tunnelUrl: "https://one.trycloudflare.com",
  deviceId: "dev_1",
  deviceName: "iPad Pro",
  pairedAt: "2026-12-16T00:00:00Z",
  readOnly: false,
  fullWorkspace: true,
  permissions: ["read", "send", "answer", "stop", "workspace"],
};

test("hostStore deduplicates by hostId, keeps tokens out of hosts.json, and purges on remove", async () => {
  const mem = memoryAdapter();
  const store = createHostStore(mem.adapter);

  const s1 = await store.saveHost(SAMPLE, "octo_dev_secret1");
  assert.equal(s1.activeHostId, "host_1234");
  assert.equal(s1.hosts.length, 1);
  assert.equal(await store.getToken("host_1234"), "octo_dev_secret1");
  assert.equal(mem.getRaw()?.includes("octo_dev_secret1"), false);

  const s2 = await store.saveHost({ ...SAMPLE, lanUrls: ["http://192.168.1.99:8799"] }, "octo_dev_secret2");
  assert.equal(s2.hosts.length, 1);
  assert.deepEqual(s2.hosts[0]?.lanUrls, ["http://192.168.1.99:8799", "http://192.168.1.20:8799"]);
  assert.equal(await store.getToken("host_1234"), "octo_dev_secret2");

  const s3 = await store.removeHost("host_1234");
  assert.equal(s3.hosts.length, 0);
  assert.equal(s3.activeHostId, null);
  assert.deepEqual(s3.connectedHostIds, []);
  assert.equal(await store.getToken("host_1234"), null);
  assert.deepEqual(mem.purged, ["host_1234"]);
});

test("hostStore tracks multiple connectedHostIds, migrates legacy state, and preserves nicknames", async () => {
  const mem = memoryAdapter();
  await mem.adapter.writeHostsJson(
    JSON.stringify({
      activeHostId: "host_1",
      hosts: [{ ...SAMPLE, hostId: "host_1", name: "Mac" }],
    }),
  );
  const store = createHostStore(mem.adapter);

  const migrated = await store.load();
  assert.deepEqual(migrated.connectedHostIds, ["host_1"]);

  // Adding a second host keeps host_1 connected in parallel
  const withTwo = await store.saveHost({ ...SAMPLE, hostId: "host_2", name: "Mac", nickname: "Studio Mac" }, "tok2");
  assert.deepEqual(withTwo.connectedHostIds, ["host_1", "host_2"]);
  assert.equal(withTwo.activeHostId, "host_2");

  // Re-saving host_2 without nickname keeps existing nickname
  const refreshed = await store.saveHost({ ...SAMPLE, hostId: "host_2", name: "Mac" });
  assert.equal(refreshed.hosts.find((h) => h.hostId === "host_2")?.nickname, "Studio Mac");
  assert.deepEqual(refreshed.connectedHostIds, ["host_1", "host_2"]);

  // Disconnecting host_1 keeps host_2 connected and updates activeHostId
  const afterDisconnect = await store.disconnectHost("host_1");
  assert.deepEqual(afterDisconnect.connectedHostIds, ["host_2"]);
  assert.equal(afterDisconnect.activeHostId, "host_2");

  // Reconnecting host_1 appends cleanly
  const reconnected = await store.connectHost("host_1");
  assert.deepEqual(reconnected.connectedHostIds, ["host_2", "host_1"]);
  assert.equal(reconnected.activeHostId, "host_1");

  // Clearing nickname deletes optional property cleanly
  const renamed = await store.updateHostMetadata("host_2", { nickname: "" });
  assert.equal(renamed.hosts.find((h) => h.hostId === "host_2")?.nickname, undefined);
});

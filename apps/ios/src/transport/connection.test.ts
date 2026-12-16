import assert from "node:assert/strict";
import test from "node:test";
import type { HostProfile } from "../hosts/types.ts";
import { ConnectionError, resolveEndpoint } from "./connection.ts";

const HOST: HostProfile = {
  hostId: "host_abc",
  name: "MacBook Pro",
  lanUrls: ["http://192.168.1.40:8799"],
  tunnelUrl: "https://tunnel.trycloudflare.com",
  deviceId: "dev_1",
  deviceName: "iPad",
  pairedAt: "2026-12-16T00:00:00Z",
  readOnly: false,
  fullWorkspace: true,
  permissions: ["read", "send", "answer", "stop", "workspace"],
};

test("resolveEndpoint prefers reachable LAN with matching host_id over tunnel", async () => {
  const res = await resolveEndpoint({
    host: HOST,
    token: "octo_dev_1",
    fetchFn: async (input) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith("http://192.168.1.40")) {
        return new Response(
          JSON.stringify({
            device_id: "dev_1",
            name: "iPad",
            status: "active",
            read_only: false,
            full_workspace: true,
            permissions: ["read", "send", "answer", "stop", "workspace"],
            host_id: "host_abc",
            transport: "lan",
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    },
  });
  assert.equal(res.baseUrl, "http://192.168.1.40:8799");
  assert.equal(res.transport, "lan");
  assert.equal(res.me.full_workspace, true);
});

test("resolveEndpoint falls back to tunnel when LAN mismatches host_id or fails", async () => {
  const res = await resolveEndpoint({
    host: HOST,
    token: "octo_dev_1",
    fetchFn: async (input) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.startsWith("http://192.168.1.40")) {
        // Different laptop happened to acquire the old LAN IP.
        return new Response(JSON.stringify({ device_id: "dev_1", name: "iPad", status: "active", host_id: "host_other", permissions: ["read"] }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          device_id: "dev_1",
          name: "iPad",
          status: "active",
          read_only: false,
          full_workspace: false,
          permissions: ["read", "send"],
          host_id: "host_abc",
          transport: "tunnel",
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(res.baseUrl, "https://tunnel.trycloudflare.com");
  assert.equal(res.transport, "tunnel");
});

test("resolveEndpoint throws typed ConnectionError on 401 and pending", async () => {
  let errReason = "";
  try {
    await resolveEndpoint({
      host: HOST,
      token: "octo_dev_1",
      fetchFn: async () => new Response(JSON.stringify({ error: { code: "device_expired" } }), { status: 401 }),
    });
  } catch (err) {
    errReason = err instanceof ConnectionError ? err.reason : "";
  }
  assert.equal(errReason, "auth_expired");

  let pendingReason = "";
  try {
    await resolveEndpoint({
      host: HOST,
      token: "octo_dev_1",
      fetchFn: async () =>
        new Response(JSON.stringify({ device_id: "dev_1", name: "iPad", status: "pending", host_id: "host_abc", permissions: [] }), { status: 200 }),
    });
  } catch (err) {
    pendingReason = err instanceof ConnectionError ? err.reason : "";
  }
  assert.equal(pendingReason, "pending");
});

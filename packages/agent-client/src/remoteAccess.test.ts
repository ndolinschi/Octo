import assert from "node:assert/strict";
import test from "node:test";
import { remoteAccessApi, type RemoteStatus } from "./remoteAccess";

test("remoteAccessApi routes LAN enable/disable and full_workspace patch calls", async () => {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fakeStatus = {
    state: "off",
    connected: false,
    cloudflared: { found: false, install: "" },
    devices: [],
    online: 0,
    pending: 0,
    acknowledged: true,
    permissions: ["read", "send", "answer", "stop"],
    idle_off_hours: 8,
    web_app: false,
  } satisfies RemoteStatus;

  const api = remoteAccessApi(async (method, path, body) => {
    calls.push({ method, path, body });
    return fakeStatus;
  });

  await api.enableLan?.(true);
  await api.disableLan?.();
  await api.setFullWorkspace?.("dev 1", true);

  assert.deepEqual(calls, [
    { method: "POST", path: "/v1/remote/lan/enable", body: { acknowledge: true } },
    { method: "POST", path: "/v1/remote/lan/disable", body: undefined },
    { method: "PATCH", path: "/v1/remote/devices/dev%201", body: { full_workspace: true } },
  ]);
});

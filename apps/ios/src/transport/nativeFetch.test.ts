import assert from "node:assert/strict";
import test from "node:test";
import { base64ToBytes, bytesToBase64, createNativeFetch } from "./nativeFetch.ts";

test("bytesToBase64 and base64ToBytes round-trip UTF-8 and binary data", () => {
  const original = new Uint8Array([0, 1, 2, 127, 128, 255, 65, 66]);
  const b64 = bytesToBase64(original);
  assert.deepEqual(Array.from(base64ToBytes(b64)), Array.from(original));
});

test("createNativeFetch allows origin once, sends headers/body base64, handles 204 and 401", async () => {
  const calls: { cmd: string; args?: Record<string, unknown> | undefined }[] = [];
  const authErrors: string[] = [];

  const fn = createNativeFetch({
    tauri: true,
    onAuthError: (code) => authErrors.push(code),
    invoke: async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      calls.push({ cmd, args });
      if (cmd === "octo_allow_origin") return "http://192.168.1.10:8799" as T;
      const req = (args?.request ?? {}) as { url?: string };
      if (req.url?.endsWith("/empty")) {
        return { status: 204, headers: [], bodyBase64: "" } as T;
      }
      if (req.url?.endsWith("/unauth")) {
        return {
          status: 401,
          headers: [["content-type", "application/json"]],
          bodyBase64: bytesToBase64(new TextEncoder().encode(JSON.stringify({ error: { code: "device_not_paired" } }))),
        } as T;
      }
      return {
        status: 200,
        headers: [["content-type", "application/json"]],
        bodyBase64: bytesToBase64(new TextEncoder().encode(JSON.stringify({ ok: true }))),
      } as T;
    },
  });

  const r1 = await fn("http://192.168.1.10:8799/v1/projects", {
    method: "POST",
    headers: { Authorization: "Bearer octo_dev_1" },
    body: JSON.stringify({ name: "demo" }),
  });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true });

  const r2 = await fn("http://192.168.1.10:8799/empty");
  assert.equal(r2.status, 204);

  const r3 = await fn("http://192.168.1.10:8799/unauth");
  assert.equal(r3.status, 401);
  assert.deepEqual(authErrors, ["device_not_paired"]);

  // Origin allowed once for all three calls.
  assert.equal(calls.filter((c) => c.cmd === "octo_allow_origin").length, 1);
});

test("createNativeFetch honors AbortSignal", async () => {
  const controller = new AbortController();
  const fn = createNativeFetch({
    tauri: true,
    invoke: async <T>(cmd: string): Promise<T> => {
      if (cmd === "octo_allow_origin") return "http://192.168.1.10:8799" as T;
      return await new Promise<T>(() => {});
    },
  });
  const pending = fn("http://192.168.1.10:8799/slow", { signal: controller.signal });
  controller.abort();
  let aborted = false;
  try {
    await pending;
  } catch (err) {
    aborted = (err as Error).name === "AbortError";
  }
  assert.equal(aborted, true);
});

import assert from "node:assert/strict";
import test from "node:test";
import { BridgeError, createHttpBridge, type BinaryFetchLike, type Bridge, type EventSourceLike, type FetchLike, type TimersLike } from "./client";
import { STREAM_STALE_MS } from "./rare";
import type { ExtensionManifest, ExtensionPermission, ExtensionRecord, ExtensionSlotName, ExtensionsApi, PluginEventEnvelope } from "./typesExtensions";

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    const fn = (globalThis as { setTimeout?: (cb: () => void, delay: number) => unknown }).setTimeout;
    if (fn) fn(r, ms);
    else r();
  });

function fakeTimers() {
  let now = Date.parse("2026-12-08T08:00:00.000Z");
  let seq = 0;
  const queue = new Map<number, { at: number; fn: () => void }>();
  const timers: TimersLike = {
    setTimeout: (fn, ms) => {
      seq += 1;
      queue.set(seq, { at: now + ms, fn });
      return seq;
    },
    clearTimeout: (id) => void queue.delete(id as number),
    now: () => now,
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of queue) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      queue.delete(next[0]);
      now = next[1].at;
      next[1].fn();
    }
    now = end;
  };
  return { timers, advance, pending: () => queue.size };
}

type JsonCall = { url: string; method: string | undefined; headers: Record<string, string> | undefined; body: string | undefined };
type BinCall = { url: string; method: string | undefined; headers: Record<string, string> | undefined; body: Uint8Array | undefined };

function makeExtension(id = "octo.turn-auditor", extra: Partial<ExtensionRecord> = {}): ExtensionRecord {
  const permissions: ExtensionPermission[] = ["middleware:harness.beforeTurn", "events:subscribe", "ui:slots"];
  const slots: ExtensionSlotName[] = ["header.actions", "dock.panel"];
  const manifest: ExtensionManifest = {
    apiVersion: "octo.plugin/v1",
    id,
    name: "Turn Auditor",
    version: "1.0.0",
    permissions,
    frontend: {
      entry: "frontend/index.js",
      styles: ["frontend/style.css"],
      slots,
      panels: [{ id: "inspector", title: "Turn Auditor" }],
    },
  };
  return {
    id,
    name: "Turn Auditor",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions,
    manifest,
    config: { tagPrompt: true },
    installedAt: "2026-12-08T08:00:00Z",
    updatedAt: "2026-12-08T08:00:00Z",
    ...extra,
  };
}

function bridgeWith(
  status: number,
  body: string,
  opts: {
    token?: string;
    binaryStatus?: number;
    binaryText?: string;
    binaryBuffer?: ArrayBuffer;
    binaryNoArrayBuffer?: boolean;
  } = {},
) {
  const jsonCalls: JsonCall[] = [];
  const binCalls: BinCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    jsonCalls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    return { ok: status >= 200 && status < 300, status, text: async () => body };
  };
  const bStatus = opts.binaryStatus ?? status;
  const bText = opts.binaryText ?? body;
  const fetchBinary: BinaryFetchLike = async (url, init) => {
    binCalls.push({ url, method: init?.method, headers: init?.headers, body: init?.body });
    return {
      ok: bStatus >= 200 && bStatus < 300,
      status: bStatus,
      text: async () => bText,
      ...(opts.binaryBuffer && !opts.binaryNoArrayBuffer ? { arrayBuffer: async () => opts.binaryBuffer as ArrayBuffer } : {}),
    };
  };
  const bridge = createHttpBridge({
    baseUrl: "http://h:1/",
    token: opts.token ?? "sec_tok",
    fetch,
    fetchBinary,
  });
  return { bridge, jsonCalls, binCalls };
}

test("extensions Proxy is lazy, non-thenable, and implements all JSON REST endpoints", async () => {
  const sample = makeExtension();
  const ev: PluginEventEnvelope = {
    eventId: "evt_1",
    seq: 42,
    type: "ext.octo.turn-auditor.metrics",
    source: "octo.turn-auditor",
    timestamp: "2026-12-08T08:01:00Z",
    projectId: "prj_1",
    sessionId: "ses_1",
    correlationId: "cor_1",
    payload: { turnsStarted: 3 },
  };

  // Non-thenable Proxy check (awaiting or JSON-serializing the proxy must not invoke remote methods).
  const { bridge: proxyProbe, jsonCalls: proxyJsonCalls } = bridgeWith(200, "{}");
  const proxyExt: ExtensionsApi & { readonly then?: unknown; readonly toJSON?: unknown } = proxyProbe.extensions;
  assert.equal(proxyExt.then, undefined);
  assert.equal(proxyExt.toJSON, undefined);
  assert.equal(await Promise.resolve(proxyProbe.extensions), proxyProbe.extensions);
  assert.equal(JSON.stringify(proxyProbe.extensions), "{}");
  assert.equal(proxyJsonCalls.length, 0);

  const cases: {
    run: (api: ExtensionsApi) => Promise<unknown>;
    reply: string;
    status?: number;
    method: string;
    path: string;
    body?: unknown;
    result?: unknown;
  }[] = [
    {
      run: (api) => api.list(),
      reply: JSON.stringify({ extensions: [sample] }),
      method: "GET",
      path: "/v1/extensions",
      result: [sample],
    },
    {
      run: (api) => api.get("octo/turn auditor"),
      reply: JSON.stringify({ extension: sample }),
      method: "GET",
      path: "/v1/extensions/octo%2Fturn%20auditor",
      result: sample,
    },
    {
      run: (api) => api.enable("octo.turn-auditor"),
      reply: JSON.stringify({ extension: sample }),
      method: "POST",
      path: "/v1/extensions/octo.turn-auditor/enable",
      result: sample,
    },
    {
      run: (api) => api.disable("octo.turn-auditor"),
      reply: JSON.stringify({ ...sample, status: "disabled", enabled: false }),
      method: "POST",
      path: "/v1/extensions/octo.turn-auditor/disable",
      result: { ...sample, status: "disabled", enabled: false },
    },
    {
      run: (api) => api.uninstall("octo.turn-auditor"),
      reply: '{"deleted":true,"id":"octo.turn-auditor"}',
      method: "DELETE",
      path: "/v1/extensions/octo.turn-auditor",
      result: { deleted: true, id: "octo.turn-auditor" },
    },
    {
      run: (api) => api.uninstall("octo.turn-auditor"),
      reply: "",
      status: 204,
      method: "DELETE",
      path: "/v1/extensions/octo.turn-auditor",
      result: { deleted: true, id: "octo.turn-auditor" },
    },
    {
      run: (api) => api.getConfig("octo.turn-auditor"),
      reply: '{"config":{"tagPrompt":true},"schema":{"type":"object"}}',
      method: "GET",
      path: "/v1/extensions/octo.turn-auditor/config",
      result: { config: { tagPrompt: true }, schema: { type: "object" } },
    },
    {
      run: (api) => api.getConfig("octo.turn-auditor"),
      reply: '{"config":{"tagPrompt":false},"schema":null}',
      method: "GET",
      path: "/v1/extensions/octo.turn-auditor/config",
      result: { config: { tagPrompt: false } },
    },
    {
      run: (api) => api.setConfig("octo.turn-auditor", { tagPrompt: false }),
      reply: JSON.stringify({ extension: { ...sample, config: { tagPrompt: false } } }),
      method: "PUT",
      path: "/v1/extensions/octo.turn-auditor/config",
      body: { config: { tagPrompt: false } },
      result: { ...sample, config: { tagPrompt: false } },
    },
    {
      run: (api) => api.callRpc<{ ok: boolean }>("octo.turn-auditor", "get/Stats", { verbose: true }),
      reply: '{"result":{"ok":true}}',
      method: "POST",
      path: "/v1/extensions/octo.turn-auditor/rpc/get%2FStats",
      body: { params: { verbose: true } },
      result: { ok: true },
    },
    {
      run: (api) => api.callRpc<number>("octo.turn-auditor", "ping"),
      reply: '{"result":0}',
      method: "POST",
      path: "/v1/extensions/octo.turn-auditor/rpc/ping",
      body: {},
      result: 0,
    },
    {
      run: (api) =>
        api.emitEvent("octo.turn-auditor", {
          type: "ext.octo.turn-auditor.metrics",
          projectId: "prj_1",
          sessionId: "ses_1",
          correlationId: "cor_1",
          payload: { turnsStarted: 3 },
        }),
      reply: JSON.stringify({ event: ev }),
      status: 202,
      method: "POST",
      path: "/v1/extensions/octo.turn-auditor/events",
      body: {
        type: "ext.octo.turn-auditor.metrics",
        projectId: "prj_1",
        sessionId: "ses_1",
        correlationId: "cor_1",
        payload: { turnsStarted: 3 },
      },
      result: ev,
    },
  ];

  for (const c of cases) {
    const { bridge, jsonCalls } = bridgeWith(c.status ?? 200, c.reply);
    const out = await c.run(bridge.extensions);
    assert.deepEqual(out, c.result, `${c.method} ${c.path}`);
    assert.equal(jsonCalls.length, 1);
    assert.equal(jsonCalls[0]?.method, c.method);
    assert.equal(jsonCalls[0]?.url, `http://h:1${c.path}`);
    assert.equal(jsonCalls[0]?.headers?.Authorization, "Bearer sec_tok");
    if (c.body !== undefined) {
      assert.deepEqual(JSON.parse(jsonCalls[0]?.body ?? "null"), c.body);
    } else {
      assert.equal(jsonCalls[0]?.body, undefined);
    }
  }
});

test("installZip sends raw Uint8Array with application/zip, Bearer auth, and optional ?enable= query", async () => {
  const sample = makeExtension();
  const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);

  const { bridge: b1, binCalls: c1 } = bridgeWith(201, JSON.stringify({ extension: sample }), { token: "zip_tok" });
  const r1 = await b1.extensions.installZip(zipBytes);
  assert.deepEqual(r1, sample);
  assert.equal(c1.length, 1);
  assert.equal(c1[0]?.url, "http://h:1/v1/extensions/install");
  assert.equal(c1[0]?.method, "POST");
  assert.equal(c1[0]?.headers?.["Content-Type"], "application/zip");
  assert.equal(c1[0]?.headers?.Authorization, "Bearer zip_tok");
  assert.equal(c1[0]?.body, zipBytes);

  const { bridge: b2, binCalls: c2 } = bridgeWith(201, JSON.stringify({ extension: sample }), { token: "" });
  await b2.extensions.installZip(zipBytes, { enable: false });
  assert.equal(c2[0]?.url, "http://h:1/v1/extensions/install?enable=false");
  assert.equal(c2[0]?.headers?.Authorization, undefined);

  const { bridge: b3, binCalls: c3 } = bridgeWith(201, JSON.stringify({ extension: sample }));
  await b3.extensions.installZip(zipBytes, { enable: true });
  assert.equal(c3[0]?.url, "http://h:1/v1/extensions/install?enable=true");
});

test("fetchAssetText sends Authorization header, normalizes path, decodes UTF-8 via TextDecoder, and rejects traversal", async () => {
  // UTF-8 bytes for "export const label = '✓ →';\n"
  const utf8 = new Uint8Array([
    0x65, 0x78, 0x70, 0x6f, 0x72, 0x74, 0x20, 0x63, 0x6f, 0x6e, 0x73, 0x74, 0x20, 0x6c, 0x61, 0x62, 0x65, 0x6c, 0x20, 0x3d, 0x20, 0x27, 0xe2, 0x9c, 0x93, 0x20,
    0xe2, 0x86, 0x92, 0x27, 0x3b, 0x0a,
  ]);

  const { bridge, binCalls } = bridgeWith(200, "", { token: "asset_tok", binaryBuffer: utf8.buffer });
  const text = await bridge.extensions.fetchAssetText("octo.turn-auditor", "./frontend//sub dir/index.js");
  assert.equal(text, "export const label = '✓ →';\n");
  assert.equal(binCalls.length, 1);
  assert.equal(binCalls[0]?.method, "GET");
  assert.equal(binCalls[0]?.url, "http://h:1/v1/extensions/octo.turn-auditor/assets/frontend/sub%20dir/index.js");
  assert.equal(binCalls[0]?.headers?.Authorization, "Bearer asset_tok");

  // Traversal and empty asset paths are refused before issuing any fetch.
  for (const badPath of ["", "/", ".", "../secret.js", "frontend/../secret.js", "frontend\\index.js"]) {
    await assert.rejects(
      bridge.extensions.fetchAssetText("octo.turn-auditor", badPath),
      (err: unknown) => err instanceof BridgeError && err.code === "invalid_request",
    );
  }
  assert.equal(binCalls.length, 1);

  // HTTP error on asset fetch surfaces BridgeError from fail().
  const { bridge: errBridge } = bridgeWith(404, "", {
    binaryStatus: 404,
    binaryText: '{"error":{"code":"not_found","message":"Extension asset not found.","hint":"Check the plugin manifest."}}',
  });
  await assert.rejects(
    errBridge.extensions.fetchAssetText("octo.turn-auditor", "/frontend/missing.js"),
    (err: unknown) => err instanceof BridgeError && err.status === 404 && err.code === "not_found" && err.hint === "Check the plugin manifest.",
  );
});

test("extensions methods map HTTP errors, network errors, and invalid envelopes to BridgeError", async () => {
  const { bridge: badZip } = bridgeWith(413, "", {
    binaryStatus: 413,
    binaryText: '{"error":{"code":"zip_too_large","message":"Plugin archive exceeds 25 MB limit.","hint":"Remove build caches before packaging."}}',
  });
  await assert.rejects(
    badZip.extensions.installZip(new Uint8Array([1, 2])),
    (err: unknown) =>
      err instanceof BridgeError &&
      err.status === 413 &&
      err.code === "zip_too_large" &&
      err.message === "Plugin archive exceeds 25 MB limit." &&
      err.hint === "Remove build caches before packaging.",
  );

  const { bridge: badList } = bridgeWith(200, '{"extensions":"not-array"}');
  await assert.rejects(badList.extensions.list(), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badGet } = bridgeWith(200, '{"extension":null}');
  await assert.rejects(badGet.extensions.get("a"), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badUninstall } = bridgeWith(200, '{"deleted":false,"id":"a"}');
  await assert.rejects(badUninstall.extensions.uninstall("a"), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badConfig } = bridgeWith(200, '{"config":null}');
  await assert.rejects(badConfig.extensions.getConfig("a"), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badEnable } = bridgeWith(200, '{"wrong":true}');
  await assert.rejects(badEnable.extensions.enable("a"), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badRpc } = bridgeWith(200, '{"ok":true}');
  await assert.rejects(badRpc.extensions.callRpc("a", "m"), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badEmit } = bridgeWith(200, '{"event":{}}');
  await assert.rejects(badEmit.extensions.emitEvent("a", { type: "ext.a.b" }), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const { bridge: badZipJson } = bridgeWith(201, "", { binaryStatus: 201, binaryText: "not-json" });
  await assert.rejects(badZipJson.extensions.installZip(new Uint8Array([1])), (err: unknown) => err instanceof BridgeError && err.code === "invalid_response");

  const netFailBridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: async () => {
      throw new TypeError("offline");
    },
    fetchBinary: async () => {
      throw new TypeError("binary offline");
    },
  });
  await assert.rejects(netFailBridge.extensions.list(), (err: unknown) => err instanceof BridgeError && err.status === 0 && err.code === "network_error");
  await assert.rejects(
    netFailBridge.extensions.installZip(new Uint8Array([1])),
    (err: unknown) => err instanceof BridgeError && err.status === 0 && err.code === "network_error" && err.message === "binary offline",
  );
  await assert.rejects(
    netFailBridge.extensions.fetchAssetText("a", "frontend/index.js"),
    (err: unknown) => err instanceof BridgeError && err.status === 0 && err.code === "network_error" && err.message === "binary offline",
  );
});

test("subscribeEvents opens /v1/extensions/events with token, handles bus.event, deduplicates seq, and maps errors to BridgeError", async () => {
  const opened: { url: string; listeners: Map<string, ((ev: { data?: unknown }) => void)[]>; closed: boolean; source: FakeES }[] = [];

  class FakeES implements EventSourceLike {
    readyState = 1;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    private readonly rec;
    constructor(url: string) {
      this.rec = { url, listeners: new Map<string, ((ev: { data?: unknown }) => void)[]>(), closed: false, source: this };
      opened.push(this.rec);
    }
    addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void {
      const list = this.rec.listeners.get(type) ?? [];
      list.push(listener);
      this.rec.listeners.set(type, list);
    }
    close(): void {
      this.rec.closed = true;
      this.readyState = 2;
    }
  }

  const t = fakeTimers();
  const bridge = createHttpBridge({ baseUrl: "http://h:1/", token: "tok 1", EventSource: FakeES, timers: t.timers });

  // Early unsubscribe before dynamic import resolves must not leak an EventSource or watchdog timer.
  const stopEarly = bridge.extensions.subscribeEvents(() => undefined);
  stopEarly();
  await sleep(20);
  assert.equal(opened.length, 0);
  assert.equal(t.pending(), 0);

  const seen: PluginEventEnvelope[] = [];
  const errors: BridgeError[] = [];
  const stop = bridge.extensions.subscribeEvents(
    (ev) => seen.push(ev),
    (err) => errors.push(err),
  );
  await sleep(20);

  assert.equal(opened.length, 1);
  const rec = opened[0];
  assert.ok(rec);
  assert.equal(rec.url, "http://h:1/v1/extensions/events?token=tok%201");
  assert.ok(rec.listeners.has("bus.event"));
  assert.ok(rec.listeners.has("heartbeat"));

  const emit = (type: string, data: unknown) => {
    for (const fn of rec.listeners.get(type) ?? []) fn({ data });
  };

  const ev1: PluginEventEnvelope = {
    eventId: "e1",
    seq: 2,
    type: "plugin.installed",
    source: "harness",
    timestamp: "2026-12-08T08:00:00Z",
    payload: { id: "octo.turn-auditor" },
  };
  const ev2: PluginEventEnvelope = {
    eventId: "e2",
    seq: 1,
    type: "ext.octo.turn-auditor.metrics",
    source: "octo.turn-auditor",
    timestamp: "2026-12-08T08:00:01Z",
    payload: { turnsStarted: 1 },
  };
  const ev3: PluginEventEnvelope = {
    eventId: "e3",
    seq: 3,
    type: "harness.tool.executed",
    source: "harness",
    timestamp: "2026-12-08T08:00:02Z",
    projectId: "prj_1",
    sessionId: "ses_1",
    payload: { toolName: "bash", durationMs: 12, isError: false },
  };

  emit("bus.event", JSON.stringify(ev1));
  emit("bus.event", JSON.stringify(ev1)); // duplicate seq ignored
  emit("bus.event", "not-json"); // malformed ignored
  emit("bus.event", JSON.stringify({ seq: 5 })); // missing type ignored
  emit("bus.event", JSON.stringify(ev2)); // seq === 1 reset accepted
  emit("bus.event", JSON.stringify(ev3));
  rec.source.onerror?.("connection lost");

  assert.deepEqual(seen, [ev1, ev2, ev3]);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof BridgeError);
  assert.equal(errors[0].code, "stream_error");
  assert.equal(errors[0].message, "connection lost");

  stop();
  assert.equal(rec.closed, true);
  assert.equal(t.pending(), 0);
});

test("subscribeEvents reconnect watchdog handles heartbeats, stale streams, and refused streams", async () => {
  const sources: FakeES[] = [];
  class FakeES implements EventSourceLike {
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    listeners = new Map<string, (ev: { data?: unknown }) => void>();
    closed = false;
    constructor(readonly url: string) {
      sources.push(this);
    }
    addEventListener(type: string, listener: (ev: { data?: unknown }) => void): void {
      this.listeners.set(type, listener);
    }
    close(): void {
      this.closed = true;
      this.readyState = 2;
    }
    open(): void {
      this.readyState = 1;
      this.onopen?.({});
    }
  }

  const t = fakeTimers();
  const bridge = createHttpBridge({ baseUrl: "http://h:1", EventSource: FakeES, timers: t.timers });
  const errors: BridgeError[] = [];
  const events: PluginEventEnvelope[] = [];
  let opens = 0;
  const stop = bridge.extensions.subscribeEvents(
    (ev) => events.push(ev),
    (err) => errors.push(err),
    () => {
      opens += 1;
    },
  );
  for (let i = 0; i < 50 && t.pending() === 0; i++) await Promise.resolve();
  assert.equal(sources.length, 1);
  assert.equal(t.pending(), 1);

  sources[0]?.open();
  assert.equal(opens, 1);
  for (let i = 0; i < 4; i++) {
    t.advance(15_000);
    sources[0]?.listeners.get("heartbeat")?.({ data: "{}" });
  }
  assert.equal(sources.length, 1, "heartbeats keep stream alive");

  // Going silent beyond STREAM_STALE_MS emits stream_stale BridgeError and reopens.
  t.advance(STREAM_STALE_MS + 5_000);
  assert.equal(sources.length, 2);
  assert.equal(sources[0]?.closed, true);
  assert.equal(errors.at(-1)?.code, "stream_stale");
  sources[1]?.open();
  assert.equal(opens, 2);

  // Refused connection (readyState === 2) backs off 1s before reopening.
  if (sources[1]) {
    sources[1].readyState = 2;
    sources[1].onerror?.("502");
  }
  t.advance(999);
  assert.equal(sources.length, 2);
  t.advance(1);
  assert.equal(sources.length, 3);

  // Reopened connection resets seq tracking and invokes onOpen.
  sources[2]?.open();
  assert.equal(opens, 3);
  sources[2]?.listeners.get("bus.event")?.({
    data: JSON.stringify({
      eventId: "e_reopen",
      seq: 2,
      type: "plugin.activated",
      source: "harness",
      timestamp: "2026-12-08T08:05:00Z",
      payload: { id: "octo.turn-auditor" },
    }),
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "plugin.activated");

  stop();
  assert.equal(sources[2]?.closed, true);
  assert.equal(t.pending(), 0);
});

test("PluginEventEnvelope narrows cleanly across all core domain events and custom ext.* events, and Bridge.extensions is optional", () => {
  const summarize = (ev: PluginEventEnvelope): string => {
    switch (ev.type) {
      case "plugin.installed":
      case "plugin.activated":
      case "plugin.deactivated":
      case "plugin.uninstalled":
        return `${ev.type}:${ev.payload.id ?? ""}`;
      case "plugin.error":
        return `err:${ev.payload.error ?? ev.payload.message ?? ""}`;
      case "plugin.config.updated":
        return `cfg:${ev.payload.id ?? ""}`;
      case "modes.updated":
        return "modes:updated";
      case "session.created":
        return `ses:${ev.payload.sessionId ?? ""}`;
      case "harness.turn.started":
        return `turn_start:${ev.payload.turnId ?? 0}`;
      case "harness.stream.chunk":
        return `chunk:${ev.payload.text ?? ""}`;
      case "harness.tool.executed":
        return `tool:${ev.payload.toolName ?? ""}`;
      case "harness.tool.blocked":
        return `blocked:${ev.payload.tool ?? ""}`;
      case "harness.turn.completed":
        return `turn_done:${ev.payload.status ?? ""}`;
      default: {
        const customType: `ext.${string}` = ev.type;
        return customType;
      }
    }
  };

  assert.equal(
    summarize({
      eventId: "1",
      seq: 1,
      type: "plugin.error",
      source: "harness",
      timestamp: "2026-12-08T08:00:00Z",
      payload: { error: "crashed" },
    }),
    "err:crashed",
  );
  assert.equal(
    summarize({
      eventId: "2",
      seq: 2,
      type: "ext.demo.ping",
      source: "demo",
      timestamp: "2026-12-08T08:00:00Z",
      payload: null,
    }),
    "ext.demo.ping",
  );

  // Confirm Bridge allows omitting `extensions` while HttpBridge guarantees it.
  const minimalBridge: Pick<Bridge, "extensions"> = {};
  assert.equal(minimalBridge.extensions, undefined);
});

test("extensions handles binary fallback without arrayBuffer, missing global fetch, and missing EventSource", async () => {
  // Without arrayBuffer on FetchResponseLike and without token, fetchAssetText falls back to text() with no Authorization header.
  const { bridge: noArr, binCalls } = bridgeWith(200, "", {
    token: "",
    binaryText: "/* css */",
    binaryNoArrayBuffer: true,
  });
  const css = await noArr.extensions.fetchAssetText("octo.turn-auditor", "frontend/style.css");
  assert.equal(css, "/* css */");
  assert.equal(binCalls[0]?.headers?.Authorization, undefined);

  // Missing global fetch & fetchBinary rejects with no_fetch.
  const g = globalThis as { fetch?: unknown; EventSource?: unknown };
  const origFetch = g.fetch;
  const origES = g.EventSource;
  g.fetch = undefined;
  g.EventSource = undefined;
  try {
    const noCap = createHttpBridge({ baseUrl: "http://h:1" });
    await assert.rejects(noCap.extensions.installZip(new Uint8Array([1, 2])), (err: unknown) => err instanceof BridgeError && err.code === "no_fetch");
    await assert.rejects(noCap.extensions.fetchAssetText("a", "frontend/index.js"), (err: unknown) => err instanceof BridgeError && err.code === "no_fetch");

    const streamErrors: BridgeError[] = [];
    const stop = noCap.extensions.subscribeEvents(
      () => undefined,
      (err) => streamErrors.push(err),
    );
    await sleep(20);
    stop();
    assert.equal(streamErrors.length, 1);
    assert.ok(streamErrors[0] instanceof BridgeError);
    assert.equal(streamErrors[0].code, "network_error");
  } finally {
    g.fetch = origFetch;
    g.EventSource = origES;
  }
});

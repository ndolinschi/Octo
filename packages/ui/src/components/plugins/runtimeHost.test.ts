import { BridgeError, type Bridge, type BridgeConfig, type ExtensionRecord, type ExtensionsApi, type PluginEventEnvelope } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider } from "../../state/app";
import { publishPluginBusReconnect, subscribePluginBusEvents, subscribePluginBusReconnect } from "../../state/pluginRuntimeBus";
import { ToolGuardProvider, useToolGuardBlocked } from "../../state/toolGuard";
import { installMinimalDom } from "../../lib/minimalDom";
import { getSlotSnapshot, unregisterPluginSlots } from "../../state/pluginSlots";
import { getPluginPanel, isPluginPanelAllowed, unregisterPluginPanels } from "../../state/pluginTabs";
import { clearToasts, getToastsSnapshot } from "../../state/toasts";
import type { PluginContext } from "./hostSdk";
import { createPluginRuntimeHost } from "./runtimeHost";
import { flushAsync, makeExtension } from "./testFixtures";

function createHarness(initialStatus: ExtensionRecord["status"] = "active") {
  let record = makeExtension({ status: initialStatus, enabled: initialStatus === "active" });
  let seq = 0;
  let onEventCb: ((ev: PluginEventEnvelope) => void) | null = null;
  let customGet: ((id: string) => Promise<ExtensionRecord>) | null = null;
  const closedTabs: string[] = [];

  const extensions: ExtensionsApi = {
    list: async () => [record],
    get: async (id) => (customGet ? customGet(id) : record),
    installZip: async () => record,
    enable: async () => record,
    disable: async () => record,
    uninstall: async () => ({ deleted: true, id: record.id }),
    getConfig: async () => ({ config: {} }),
    setConfig: async (_id, config) => ({ ...record, config }),
    fetchAssetText: async (_id, path) => (path.endsWith(".css") ? ".s{color:red}" : "export function activate() {}"),
    callRpc: async <T = unknown>() => ({ ok: true }) as T,
    emitEvent: async (id, input) => ({
      eventId: "ev_emit",
      seq: ++seq,
      type: input.type as `ext.${string}`,
      source: `plugin:${id}`,
      timestamp: "2026-12-08T00:00:00Z",
      payload: input.payload,
    }),
    subscribeEvents: (onEvent) => {
      onEventCb = onEvent;
      return () => {
        onEventCb = null;
      };
    },
  };

  const runtime = createPluginRuntimeHost({
    extensions,
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
    onClosePluginTabs: (pluginId) => closedTabs.push(pluginId),
    loaderOverrides: {
      createBlobUrl: () => "blob:runtime-test",
      revokeBlobUrl: () => undefined,
      injectStyle: () => () => undefined,
      importModule: async () => ({
        activate(sdk: PluginContext) {
          sdk.slots.register("header.actions", { id: "badge", render: () => "badge" });
          sdk.slots.registerPanel({ id: "main", title: "Sample Panel", render: () => "panel" });
        },
      }),
    },
  });

  const emit = (ev: Omit<PluginEventEnvelope, "eventId" | "seq" | "source" | "timestamp">) => {
    onEventCb?.({
      eventId: `ev_${++seq}`,
      seq,
      source: "harness",
      timestamp: "2026-12-08T00:00:00Z",
      ...ev,
    } as PluginEventEnvelope);
  };

  return {
    runtime,
    closedTabs,
    emit,
    setRecord: (next: Partial<ExtensionRecord>) => {
      record = { ...record, ...next };
    },
    setGetHandler: (fn: ((id: string) => Promise<ExtensionRecord>) | null) => {
      customGet = fn;
    },
  };
}

test("plugin.error with hook keeps active frontend loaded and shows warn toast when backend status is active", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginPanels("octo.sample");

  const h = createHarness("active");
  try {
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    assert.equal(getPluginPanel("octo.sample", "main")?.title, "Sample Panel");

    h.emit({
      type: "plugin.error",
      payload: {
        id: "octo.sample",
        pluginId: "octo.sample",
        hook: "http.request",
        error: "middleware timed out after 1000ms",
      },
    });

    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    assert.equal(getPluginPanel("octo.sample", "main")?.title, "Sample Panel");
    assert.deepEqual(h.closedTabs, []);

    const toasts = getToastsSnapshot();
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]?.tone, "warn");
    assert.equal(toasts[0]?.title, "Plugin warning (octo.sample)");
    assert.match(toasts[0]?.message ?? "", /http\.request/);
    assert.match(toasts[0]?.message ?? "", /middleware timed out/);
  } finally {
    h.runtime.dispose();
    clearToasts();
  }
});

test("plugin.error with hook unloads frontend and closes tabs when backend status is error or disabled", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginPanels("octo.sample");

  const h = createHarness("active");
  try {
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);

    h.setRecord({ status: "error", enabled: false, lastError: "worker crashed" });
    h.emit({
      type: "plugin.error",
      payload: {
        id: "octo.sample",
        pluginId: "octo.sample",
        hook: "harness.beforeTurn",
        error: "worker exited",
      },
    });

    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), false);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getPluginPanel("octo.sample", "main"), undefined);
    assert.deepEqual(h.closedTabs, ["octo.sample"]);

    const toasts = getToastsSnapshot();
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]?.tone, "err");
    assert.equal(toasts[0]?.title, "Plugin error (octo.sample)");
  } finally {
    h.runtime.dispose();
    clearToasts();
  }
});

test("fatal plugin.error without hook unloads frontend immediately and closes dock tabs", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginPanels("octo.sample");

  const h = createHarness("active");
  try {
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);

    h.emit({
      type: "plugin.error",
      payload: {
        id: "octo.sample",
        pluginId: "octo.sample",
        error: "worker exceeded 3 crash limit",
      },
    });

    assert.equal(h.runtime.isLoaded("octo.sample"), false);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getPluginPanel("octo.sample", "main"), undefined);
    assert.deepEqual(h.closedTabs, ["octo.sample"]);

    const toasts = getToastsSnapshot();
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]?.tone, "err");
    assert.match(toasts[0]?.message ?? "", /3 crash limit/);
  } finally {
    h.runtime.dispose();
    clearToasts();
  }
});

test("plugin.error ignores stale get() result after reactivation and handles 404 vs transient get() failures", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginPanels("octo.sample");

  const h = createHarness("active");
  try {
    await flushAsync();

    // 1) Transient 500 during hook warning probe keeps frontend active and warns.
    h.setGetHandler(async () => {
      throw new BridgeError(500, "internal_error", "temporary failure");
    });
    h.emit({
      type: "plugin.error",
      payload: { id: "octo.sample", hook: "http.request", error: "timeout" },
    });
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);
    assert.deepEqual(h.closedTabs, []);
    assert.equal(getToastsSnapshot().at(-1)?.tone, "warn");

    // 2) Stale get() from before plugin.activated must not unload reactivated plugin.
    let resolveStale!: (rec: ExtensionRecord) => void;
    h.setGetHandler(
      () =>
        new Promise<ExtensionRecord>((resolve) => {
          resolveStale = resolve;
        }),
    );
    h.emit({
      type: "plugin.error",
      payload: { id: "octo.sample", hook: "http.request", error: "transient" },
    });
    h.emit({
      type: "plugin.activated",
      payload: {
        id: "octo.sample",
        extension: makeExtension({ id: "octo.sample", status: "active", updatedAt: "2026-12-08T00:05:00Z" }),
      },
    });
    await flushAsync();
    resolveStale(makeExtension({ id: "octo.sample", status: "error", enabled: false }));
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);
    assert.deepEqual(h.closedTabs, []);

    // 3) 404 during hook probe means plugin was uninstalled -> unload cleanly.
    h.setGetHandler(async () => {
      throw new BridgeError(404, "not_found", "missing");
    });
    h.emit({
      type: "plugin.error",
      payload: { id: "octo.sample", hook: "http.request", error: "gone" },
    });
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), false);
    assert.deepEqual(h.closedTabs, ["octo.sample"]);
  } finally {
    h.runtime.dispose();
    clearToasts();
  }
});

test("startup loadAll skips plugins whose generation advanced via in-flight SSE events", async () => {
  clearToasts();
  unregisterPluginSlots("octo.a");
  unregisterPluginSlots("octo.b");
  unregisterPluginSlots("octo.c");
  unregisterPluginPanels("octo.a");
  unregisterPluginPanels("octo.b");
  unregisterPluginPanels("octo.c");

  let resolveList!: (records: ExtensionRecord[]) => void;
  const eventSub: { onEvent?: ((ev: PluginEventEnvelope) => void) | undefined } = {};
  const loadedVersions = new Map<string, string>();
  const closedTabs: string[] = [];

  const aV1 = makeExtension({ id: "octo.a", version: "1.0.0", updatedAt: "2026-12-08T00:00:00Z" });
  const aV2 = makeExtension({ id: "octo.a", version: "2.0.0", updatedAt: "2026-12-08T00:01:00Z" });
  const bActive = makeExtension({ id: "octo.b", version: "1.0.0", updatedAt: "2026-12-08T00:00:00Z" });
  const cNew = makeExtension({ id: "octo.c", version: "1.0.0", updatedAt: "2026-12-08T00:02:00Z" });

  const extensions: ExtensionsApi = {
    list: () =>
      new Promise<ExtensionRecord[]>((resolve) => {
        resolveList = resolve;
      }),
    get: async (id) => (id === "octo.a" ? aV2 : id === "octo.c" ? cNew : bActive),
    installZip: async () => aV1,
    enable: async () => aV1,
    disable: async () => bActive,
    uninstall: async () => ({ deleted: true, id: "octo.b" }),
    getConfig: async () => ({ config: {} }),
    setConfig: async (_id, config) => ({ ...aV1, config }),
    fetchAssetText: async (id) => `export const pluginId = "${id}";`,
    callRpc: async <T = unknown>() => ({}) as T,
    emitEvent: async (id, input) => ({
      eventId: "e1",
      seq: 1,
      type: input.type as `ext.${string}`,
      source: `plugin:${id}`,
      timestamp: "2026-12-08T00:00:00Z",
      payload: input.payload,
    }),
    subscribeEvents: (onEvent) => {
      eventSub.onEvent = onEvent;
      return () => {
        eventSub.onEvent = undefined;
      };
    },
  };

  let blobSeq = 0;
  const blobVersion = new Map<string, string>();
  const runtime = createPluginRuntimeHost({
    extensions,
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
    onClosePluginTabs: (id) => closedTabs.push(id),
    loaderOverrides: {
      createBlobUrl: (code) => {
        const url = `blob:race-${++blobSeq}`;
        blobVersion.set(url, code);
        return url;
      },
      revokeBlobUrl: () => undefined,
      injectStyle: () => () => undefined,
      importModule: async (url) => {
        const code = blobVersion.get(url) ?? "";
        const match = /"([^"]+)"/.exec(code);
        const id = match?.[1] ?? "unknown";
        return {
          activate() {
            loadedVersions.set(id, id === "octo.a" ? "v2" : "v1");
          },
        };
      },
    },
  });

  try {
    // While initial list() is in flight:
    // 1) octo.a is upgraded to v2 via SSE
    eventSub.onEvent?.({
      eventId: "e_a2",
      seq: 1,
      type: "plugin.activated",
      source: "harness",
      timestamp: "2026-12-08T00:01:00Z",
      payload: { id: "octo.a", extension: aV2 },
    });
    // 2) octo.b is deactivated via SSE
    eventSub.onEvent?.({
      eventId: "e_b_off",
      seq: 2,
      type: "plugin.deactivated",
      source: "harness",
      timestamp: "2026-12-08T00:01:30Z",
      payload: { id: "octo.b" },
    });
    // 3) octo.c is newly installed & activated via SSE (absent from stale list)
    eventSub.onEvent?.({
      eventId: "e_c_on",
      seq: 3,
      type: "plugin.activated",
      source: "harness",
      timestamp: "2026-12-08T00:02:00Z",
      payload: { id: "octo.c", extension: cNew },
    });
    await flushAsync();

    // Now stale initial list resolves with [aV1, bActive] (without cNew).
    resolveList([aV1, bActive]);
    await flushAsync();

    assert.equal(runtime.isLoaded("octo.a"), true);
    assert.equal(loadedVersions.get("octo.a"), "v2", "stale list must not overwrite SSE v2");
    assert.equal(runtime.isLoaded("octo.b"), false, "stale list must not reload SSE-deactivated plugin");
    assert.equal(runtime.isLoaded("octo.c"), true, "stale list must not unload newly SSE-activated plugin");
    assert.deepEqual(closedTabs, ["octo.b"]);
  } finally {
    runtime.dispose();
    clearToasts();
  }
});

test("SSE reconnect triggers re-sync and reconciles missed activations and removals", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginSlots("octo.added");
  unregisterPluginPanels("octo.sample");
  unregisterPluginPanels("octo.added");

  let records: ExtensionRecord[] = [makeExtension({ id: "octo.sample", version: "1.0.0" })];
  let listCalls = 0;
  const streamHooks: { onOpen?: (() => void) | undefined } = {};
  const closedTabs: string[] = [];

  const extensions: ExtensionsApi = {
    list: async () => {
      listCalls += 1;
      return records;
    },
    get: async (id) => records.find((r) => r.id === id) ?? makeExtension({ id }),
    installZip: async () => records[0] ?? makeExtension(),
    enable: async () => records[0] ?? makeExtension(),
    disable: async () => records[0] ?? makeExtension(),
    uninstall: async () => ({ deleted: true, id: "octo.sample" }),
    getConfig: async () => ({ config: {} }),
    setConfig: async (_id, config) => ({ ...(records[0] ?? makeExtension()), config }),
    fetchAssetText: async (_id, path) => (path.endsWith(".css") ? ".x{}" : "export function activate() {}"),
    callRpc: async <T = unknown>() => ({}) as T,
    emitEvent: async (id, input) => ({
      eventId: "e1",
      seq: 1,
      type: input.type as `ext.${string}`,
      source: `plugin:${id}`,
      timestamp: "2026-12-08T00:00:00Z",
      payload: input.payload,
    }),
    subscribeEvents: (_onEvent, _onError, onOpen) => {
      streamHooks.onOpen = onOpen;
      return () => {
        streamHooks.onOpen = undefined;
      };
    },
  };

  const runtime = createPluginRuntimeHost({
    extensions,
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
    onClosePluginTabs: (id) => closedTabs.push(id),
    loaderOverrides: {
      createBlobUrl: () => "blob:reconn",
      revokeBlobUrl: () => undefined,
      injectStyle: () => () => undefined,
      importModule: async () => ({ activate: () => undefined }),
    },
  });

  try {
    await flushAsync();
    assert.equal(listCalls, 1);
    assert.equal(runtime.isLoaded("octo.sample"), true);

    // Initial SSE open does not cause a redundant list().
    streamHooks.onOpen?.();
    await flushAsync();
    assert.equal(listCalls, 1);

    // While disconnected, octo.sample was disabled and octo.added was installed & activated.
    records = [makeExtension({ id: "octo.added", version: "1.0.0" })];
    streamHooks.onOpen?.();
    await flushAsync();

    assert.equal(listCalls, 2);
    assert.equal(runtime.isLoaded("octo.sample"), false);
    assert.equal(runtime.isLoaded("octo.added"), true);
    assert.deepEqual(closedTabs, ["octo.sample"]);
  } finally {
    runtime.dispose();
    clearToasts();
  }
});

test("applyRecord loads active plugins and unloads disabled ones; unload cancels in-flight activation and closes dock tabs", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginPanels("octo.sample");

  const h = createHarness("disabled");
  try {
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), false);
    assert.deepEqual(h.closedTabs, []);

    h.runtime.applyRecord(makeExtension({ status: "active", enabled: true }));
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    assert.equal(getPluginPanel("octo.sample", "main")?.title, "Sample Panel");
    assert.deepEqual(h.closedTabs, []);

    h.runtime.applyRecord(makeExtension({ status: "disabled", enabled: false }));
    assert.equal(h.runtime.isLoaded("octo.sample"), false);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getPluginPanel("octo.sample", "main"), undefined);
    assert.deepEqual(h.closedTabs, ["octo.sample"]);

    h.runtime.applyRecord(makeExtension({ status: "active", enabled: true }));
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);

    h.runtime.unload("octo.sample");
    assert.equal(h.runtime.isLoaded("octo.sample"), false);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getPluginPanel("octo.sample", "main"), undefined);
    assert.deepEqual(h.closedTabs, ["octo.sample", "octo.sample"]);

    // In-flight plugin.installed get() superseded by unload() must not reactivate the plugin.
    const pending: { resolve?: (rec: ExtensionRecord) => void } = {};
    h.setGetHandler(
      () =>
        new Promise((resolve) => {
          pending.resolve = resolve;
        }),
    );
    h.emit({ type: "plugin.installed", payload: { pluginId: "octo.sample" } });
    h.runtime.unload("octo.sample");
    pending.resolve?.(makeExtension({ status: "active", enabled: true }));
    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), false);
  } finally {
    h.runtime.dispose();
    unregisterPluginSlots("octo.sample");
    unregisterPluginPanels("octo.sample");
    clearToasts();
  }
});

test("runtimeHost broadcasts plugin.* events and reconnect notifications to pluginRuntimeBus subscribers", async () => {
  clearToasts();
  unregisterPluginSlots("octo.bus");
  unregisterPluginPanels("octo.bus");

  const hooks: {
    onEvent?: (ev: PluginEventEnvelope) => void;
    onError?: (err: BridgeError) => void;
    onOpen?: () => void;
  } = {};
  const busEvents: PluginEventEnvelope[] = [];
  let reconnectCount = 0;

  const unsubBus = subscribePluginBusEvents((ev) => {
    busEvents.push(ev);
  });
  const unsubReconnect = subscribePluginBusReconnect(() => {
    reconnectCount += 1;
  });

  const extensions: ExtensionsApi = {
    list: async () => [],
    get: async () => makeExtension({ id: "octo.bus", status: "disabled", enabled: false }),
    installZip: async () => makeExtension({ id: "octo.bus" }),
    enable: async () => makeExtension({ id: "octo.bus" }),
    disable: async () => makeExtension({ id: "octo.bus", status: "disabled", enabled: false }),
    uninstall: async () => ({ deleted: true, id: "octo.bus" }),
    getConfig: async () => ({ config: {} }),
    setConfig: async () => makeExtension({ id: "octo.bus" }),
    fetchAssetText: async () => "export function activate() {}",
    callRpc: async <T = unknown>() => ({}) as T,
    emitEvent: async () => ({
      eventId: "ev_emit",
      seq: 99,
      type: "ext.octo.bus.ping",
      source: "plugin:octo.bus",
      timestamp: "2026-12-08T00:00:00Z",
      payload: {},
    }),
    subscribeEvents: (onEvent, onError, onOpen) => {
      hooks.onEvent = onEvent;
      if (onError) hooks.onError = onError;
      if (onOpen) hooks.onOpen = onOpen;
      return () => {
        delete hooks.onEvent;
        delete hooks.onError;
        delete hooks.onOpen;
      };
    },
  };

  const runtime = createPluginRuntimeHost({
    extensions,
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
  });

  try {
    await flushAsync();

    hooks.onEvent?.({
      eventId: "ev_1",
      seq: 1,
      type: "harness.turn.started",
      source: "harness",
      timestamp: "2026-12-08T00:00:00Z",
      payload: {},
    });
    hooks.onEvent?.({
      eventId: "ev_2",
      seq: 2,
      type: "plugin.installed",
      source: "harness",
      timestamp: "2026-12-08T00:00:00Z",
      payload: { pluginId: "octo.bus", record: makeExtension({ id: "octo.bus", status: "disabled", enabled: false }) },
    });
    hooks.onEvent?.({
      eventId: "ev_3",
      seq: 3,
      type: "plugin.uninstalled",
      source: "harness",
      timestamp: "2026-12-08T00:00:00Z",
      payload: { pluginId: "octo.bus" },
    });
    hooks.onEvent?.({
      eventId: "ev_4",
      seq: 4,
      type: "harness.tool.blocked",
      source: "harness",
      timestamp: "2026-12-08T00:00:00Z",
      payload: { id: "blk_1", timestamp: "2026-12-08T00:00:00Z", tool: "bash", reason: "denied" },
    });

    assert.deepEqual(
      busEvents.map((e) => e.type),
      ["plugin.installed", "plugin.uninstalled", "harness.tool.blocked"],
    );

    // Initial SSE open should not trigger a reconnect signal.
    hooks.onOpen?.();
    await flushAsync();
    assert.equal(reconnectCount, 0);

    // Reconnect after error or subsequent open notifies Settings subscribers.
    hooks.onError?.(new BridgeError(500, "stream_lost", "stream lost"));
    hooks.onOpen?.();
    await flushAsync();
    assert.equal(reconnectCount, 1);

    hooks.onOpen?.();
    await flushAsync();
    assert.equal(reconnectCount, 2);
  } finally {
    unsubBus();
    unsubReconnect();
    runtime.dispose();
    unregisterPluginSlots("octo.bus");
    unregisterPluginPanels("octo.bus");
    clearToasts();
  }
});

test("runtimeHost marks plugin panels synced after startup and resets on dispose for tab pruning", async () => {
  clearToasts();
  unregisterPluginSlots("octo.sample");
  unregisterPluginPanels("octo.sample");

  const h = createHarness("active");
  try {
    // Before initial sync completes, uninstalled/unloaded panels remain allowed so startup does not drop persisted tabs.
    assert.equal(isPluginPanelAllowed("octo.sample", "main"), true);
    assert.equal(isPluginPanelAllowed("octo.removed", "main"), true);

    await flushAsync();
    assert.equal(h.runtime.isLoaded("octo.sample"), true);
    assert.equal(isPluginPanelAllowed("octo.sample", "main"), true);
    assert.equal(isPluginPanelAllowed("octo.removed", "main"), false);

    h.runtime.unload("octo.sample");
    assert.equal(isPluginPanelAllowed("octo.sample", "main"), false);
  } finally {
    h.runtime.dispose();
    assert.equal(isPluginPanelAllowed("octo.sample", "main"), true);
    unregisterPluginSlots("octo.sample");
    unregisterPluginPanels("octo.sample");
    clearToasts();
  }
});

test("runtimeHost forwards harness.tool.blocked through plugin bus into Tool Guard store", async () => {
  const restore = installMinimalDom();
  let onEventCb: ((ev: PluginEventEnvelope) => void) | undefined;
  let listCalls = 0;

  const extensions: ExtensionsApi = {
    list: async () => [],
    get: async () => {
      throw new Error("unused");
    },
    installZip: async () => {
      throw new Error("unused");
    },
    enable: async () => {
      throw new Error("unused");
    },
    disable: async () => {
      throw new Error("unused");
    },
    uninstall: async () => ({ deleted: true, id: "x" }),
    getConfig: async () => ({ config: {} }),
    setConfig: async () => {
      throw new Error("unused");
    },
    fetchAssetText: async () => "",
    callRpc: async <T = unknown>() => ({}) as T,
    emitEvent: async () => ({
      eventId: "ev_emit",
      seq: 1,
      type: "ext.test.ping",
      source: "plugin:test",
      timestamp: "2026-12-20T20:00:00Z",
      payload: {},
    }),
    subscribeEvents: (onEvent) => {
      onEventCb = onEvent;
      return () => {
        onEventCb = undefined;
      };
    },
  };

  const bridge = {
    async health() {
      return { ok: true, version: "test" };
    },
    async listProjects() {
      return [];
    },
    async getConfig() {
      return { builtin_loop: { available: true } } as BridgeConfig;
    },
    extensions,
    toolGuard: {
      async listBlocked() {
        listCalls += 1;
        return { items: [], total: 0 };
      },
    },
  } as unknown as Bridge;

  let probe: { count: number; loaded: boolean; tool: string | null } = { count: 0, loaded: false, tool: null };
  function Probe() {
    const snap = useToolGuardBlocked();
    probe = { count: snap.count, loaded: snap.loaded, tool: snap.items[0]?.tool ?? null };
    return null;
  }

  const runtime = createPluginRuntimeHost({
    extensions,
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
  });

  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        createElement(AppProvider, {
          bridge,
          bridgeUrl: "http://127.0.0.1:8790",
          shell: "desktop",
          demo: false,
          children: createElement(ToolGuardProvider, {
            projectId: "prj_1",
            sessionId: "ses_1",
            children: createElement(Probe),
          }),
        }),
      );
    });
    for (let i = 0; i < 8; i++) await act(async () => Promise.resolve());
    await flushAsync();
    assert.ok(probe.loaded);
    assert.equal(probe.count, 0);
    assert.ok(listCalls >= 1);

    onEventCb?.({
      eventId: "ev_blocked",
      seq: 10,
      type: "harness.tool.blocked",
      source: "harness",
      timestamp: "2026-12-20T20:00:00Z",
      payload: {
        id: "blk_sse",
        timestamp: "2026-12-20T20:00:00Z",
        tool: "bash",
        reason: "denied",
        projectId: "prj_1",
        sessionId: "ses_1",
      },
    });
    await act(async () => Promise.resolve());
    assert.equal(probe.count, 1);
    assert.equal(probe.tool, "bash");

    publishPluginBusReconnect();
    await act(async () => Promise.resolve());
    await flushAsync();
    assert.ok(listCalls >= 2);
  } finally {
    await act(async () => root.unmount());
    runtime.dispose();
    restore();
  }
});

import type { ExtensionManifest, ExtensionRecord, ExtensionsApi } from "@octo/agent-client";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getSlotSnapshot, unregisterPluginSlots } from "../../state/pluginSlots";
import { getPluginPanel, unregisterPluginPanels } from "../../state/pluginTabs";
import { clearToasts, getToastsSnapshot } from "../../state/toasts";
import { PluginSlot } from "../shared/PluginSlot";
import { createPluginSdk, ensurePluginHostBridge, isValidPluginTopic, isValidTopicPattern, matchTopicPattern, type PluginContext } from "./hostSdk";
import { createPluginLoader } from "./loader";

function sampleExtension(over: Partial<ExtensionRecord> = {}): ExtensionRecord {
  const id = over.id ?? "octo.sample";
  return {
    id,
    name: "Sample Plugin",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions: ["ui:slots", "ui:panel", "ui:toast", "events:subscribe", "events:emit", "config:read", "config:write", "rpc:handle"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id,
      name: "Sample Plugin",
      version: "1.0.0",
      permissions: ["ui:slots", "ui:panel", "ui:toast", "events:subscribe", "events:emit", "config:read", "config:write", "rpc:handle"],
      frontend: {
        entry: "frontend/index.js",
        styles: ["frontend/style.css"],
        slots: ["header.actions"],
        panels: [{ id: "main", title: "Sample Panel" }],
      },
    },
    config: {},
    installedAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    ...over,
  };
}

function stubExtensionsApi(over: Partial<ExtensionsApi> = {}): ExtensionsApi {
  const record = sampleExtension();
  return {
    list: async () => [record],
    get: async () => record,
    installZip: async () => record,
    enable: async () => record,
    disable: async () => record,
    uninstall: async () => ({ deleted: true, id: record.id }),
    getConfig: async () => ({ config: { enabled: true } }),
    setConfig: async (_id, config) => ({ ...record, config }),
    fetchAssetText: async (_id, path) => (path.endsWith(".css") ? ".sample { color: var(--octo-fg); }" : "export function activate() {}"),
    callRpc: async <T = unknown>() => ({ ok: true }) as T,
    emitEvent: async (id, input) => ({
      eventId: "ev_1",
      seq: 1,
      type: input.type as `ext.${string}`,
      source: `plugin:${id}`,
      timestamp: "2026-12-08T00:00:00Z",
      payload: input.payload,
    }),
    subscribeEvents: () => () => undefined,
    ...over,
  };
}

test("topic pattern and plugin topic helpers match Go eventbus rules", () => {
  assert.equal(isValidTopicPattern("*"), true);
  assert.equal(isValidTopicPattern("harness.*"), true);
  assert.equal(isValidTopicPattern("ext.octo.turn-auditor.metrics"), true);
  assert.equal(isValidTopicPattern(""), false);
  assert.equal(isValidTopicPattern("harness..bad"), false);

  assert.equal(isValidPluginTopic("octo.turn-auditor", "ext.octo.turn-auditor.metrics"), true);
  assert.equal(isValidPluginTopic("octo.turn-auditor", "ext.other.metrics"), false);
  assert.equal(isValidPluginTopic("octo.turn-auditor", "ext.octo.turn-auditor.*"), false);

  assert.equal(matchTopicPattern("*", "harness.turn.started"), true);
  assert.equal(matchTopicPattern("harness.*", "harness.turn.started"), true);
  assert.equal(matchTopicPattern("harness.*", "harness"), false);
  assert.equal(matchTopicPattern("ext.octo.turn-auditor.metrics", "ext.octo.turn-auditor.metrics"), true);
});

test("ensurePluginHostBridge exposes single React 19 host instance on globalThis", () => {
  const bridge = ensurePluginHostBridge();
  assert.equal(bridge.version, 1);
  assert.equal(typeof bridge.react.createElement, "function");
  assert.equal(typeof bridge.jsxRuntime.jsx, "function");
  assert.equal(globalThis.__OCTO_PLUGIN_HOST__, bridge);
});

test("createPluginSdk enforces manifest permissions and cleans up every registration on dispose", async () => {
  clearToasts();
  unregisterPluginSlots("octo.perms");
  unregisterPluginPanels("octo.perms");

  const restricted = sampleExtension({ id: "octo.perms", permissions: ["ui:slots"] });
  const emitted: string[] = [];
  const subs: string[] = [];
  const { sdk, dispose } = createPluginSdk(restricted, {
    extensions: stubExtensionsApi({
      emitEvent: async (id, input) => {
        emitted.push(input.type);
        return {
          eventId: "ev_1",
          seq: 1,
          type: input.type as `ext.${string}`,
          source: `plugin:${id}`,
          timestamp: "2026-12-08T00:00:00Z",
          payload: input.payload,
        };
      },
    }),
    registerEventSubscription: (_pid, pattern) => {
      subs.push(pattern);
      return () => undefined;
    },
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: null, theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
  });

  try {
    assert.throws(() => sdk.slots.registerPanel({ id: "p", title: "Panel", render: () => null }), /ui:panel/);
    assert.throws(() => sdk.ui.toast("nope"), /ui:toast/);
    assert.throws(() => sdk.events.subscribe("harness.*", () => undefined), /events:subscribe/);
    assert.throws(() => sdk.events.emit("done"), /events:emit/);
    assert.throws(() => sdk.api.callRpc("ping"), /rpc:handle/);
    assert.throws(() => sdk.ui.openPanel("p"), /ui:panel/);
    await assert.rejects(sdk.api.getConfig(), (err: unknown) => err instanceof Error && err.message.includes("config:read"));
    assert.throws(() => sdk.api.setConfig({ a: 1 }), /config:write/);

    // Allowed ui:slots works and cleans up on dispose().
    sdk.slots.register("header.actions", { id: "btn", render: () => "hi" });
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    dispose();
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.deepEqual(emitted, []);
    assert.deepEqual(subs, []);
  } finally {
    dispose();
    clearToasts();
  }
});

test("createPluginLoader loads assets, injects styles, activates module, revokes Blob URL even on error, and cleans up on unload", async () => {
  clearToasts();
  unregisterPluginSlots("octo.load");
  unregisterPluginPanels("octo.load");

  const fetched: string[] = [];
  const revoked: string[] = [];
  const injected: string[] = [];
  const removedStyles: string[] = [];
  const unsubscribed: string[] = [];
  const errors: Error[] = [];
  let userDisposed = 0;

  const record = sampleExtension({ id: "octo.load" });
  const loader = createPluginLoader({
    extensions: stubExtensionsApi({
      fetchAssetText: async (_id, path) => {
        fetched.push(path);
        return path.endsWith(".css") ? ".x{color:red}" : "export function activate() {}";
      },
      emitEvent: async (id, input) => ({
        eventId: "e1",
        seq: 1,
        type: input.type as `ext.${string}`,
        source: `plugin:${id}`,
        timestamp: "2026-12-08T00:00:00Z",
        payload: input.payload,
      }),
    }),
    hostCallbacks: {
      registerEventSubscription: (_pid, pattern) => () => unsubscribed.push(pattern),
      getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
    },
    createBlobUrl: () => "blob:mock-plugin-1",
    revokeBlobUrl: (url) => revoked.push(url),
    injectStyle: (_pid, path, css) => {
      injected.push(`${path}:${css}`);
      return () => removedStyles.push(path);
    },
    importModule: async (url) => {
      assert.equal(url, "blob:mock-plugin-1");
      return {
        activate(sdk: PluginContext) {
          sdk.slots.register("header.actions", { id: "pill", render: () => "pill" });
          sdk.slots.registerPanel({ id: "inspector", title: "Inspector", render: () => "panel" });
          sdk.events.subscribe("harness.*", () => undefined);
          sdk.ui.toast({ title: "Loaded", message: "Ready", tone: "success", durationMs: 0 });
          return () => {
            userDisposed += 1;
          };
        },
      };
    },
    onError: (_pid, err) => errors.push(err),
  });

  try {
    const ok = await loader.loadPlugin(record);
    assert.equal(ok, true);
    assert.equal(loader.isLoaded("octo.load"), true);
    assert.deepEqual(fetched, ["frontend/index.js", "frontend/style.css"]);
    assert.deepEqual(injected, ["frontend/style.css:.x{color:red}"]);
    assert.deepEqual(revoked, ["blob:mock-plugin-1"]);
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    assert.equal(getPluginPanel("octo.load", "inspector")?.title, "Inspector");
    assert.equal(getToastsSnapshot().length, 1);

    // Unload cleans up user disposer, styles, slots, panels, and event listeners.
    loader.unloadPlugin("octo.load");
    assert.equal(loader.isLoaded("octo.load"), false);
    assert.equal(userDisposed, 1);
    assert.deepEqual(removedStyles, ["frontend/style.css"]);
    assert.deepEqual(unsubscribed, ["harness.*"]);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getPluginPanel("octo.load", "inspector"), undefined);
    assert.deepEqual(errors, []);
  } finally {
    loader.disposeAll();
    clearToasts();
  }
});

test("createPluginLoader revokes Blob URL and rolls back styles when module import or activate fails", async () => {
  unregisterPluginSlots("octo.fail");
  unregisterPluginPanels("octo.fail");

  const revoked: string[] = [];
  const removedStyles: string[] = [];
  const errors: string[] = [];
  const record = sampleExtension({ id: "octo.fail" });

  const loader = createPluginLoader({
    extensions: stubExtensionsApi(),
    hostCallbacks: {
      registerEventSubscription: () => () => undefined,
      getWorkspaceSnapshot: () => ({ projectId: null, sessionId: null, theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
    },
    createBlobUrl: () => "blob:fail-1",
    revokeBlobUrl: (url) => revoked.push(url),
    injectStyle: (_pid, path) => () => removedStyles.push(path),
    importModule: async () => {
      throw new Error("syntax error in plugin");
    },
    onError: (pid, err) => errors.push(`${pid}:${err.message}`),
  });

  const ok = await loader.loadPlugin(record);
  assert.equal(ok, false);
  assert.equal(loader.isLoaded("octo.fail"), false);
  assert.deepEqual(revoked, ["blob:fail-1"]);
  assert.deepEqual(removedStyles, ["frontend/style.css"]);
  assert.deepEqual(errors, ["octo.fail:syntax error in plugin"]);
});

test("createPluginLoader aborts activation cleanly if unloaded mid-fetch", async () => {
  unregisterPluginSlots("octo.race");
  let resolveFetch!: (code: string) => void;
  let activated = false;

  const loader = createPluginLoader({
    extensions: stubExtensionsApi({
      fetchAssetText: (_id, path) => {
        if (path.endsWith(".css")) return Promise.resolve("");
        return new Promise((resolve) => {
          resolveFetch = resolve;
        });
      },
    }),
    hostCallbacks: {
      registerEventSubscription: () => () => undefined,
      getWorkspaceSnapshot: () => ({ projectId: null, sessionId: null, theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
    },
    createBlobUrl: () => "blob:race-1",
    revokeBlobUrl: () => undefined,
    injectStyle: () => () => undefined,
    importModule: async () => ({
      activate: () => {
        activated = true;
      },
    }),
  });

  const pending = loader.loadPlugin(sampleExtension({ id: "octo.race" }));
  loader.unloadPlugin("octo.race");
  resolveFetch("export function activate() {}");

  const ok = await pending;
  assert.equal(ok, false);
  assert.equal(activated, false);
  assert.equal(loader.isLoaded("octo.race"), false);
});

test("createPluginLoader activates real turn-auditor ESM frontend, renders slots & panel via host React 19, and cleans up", async () => {
  const manifestUrl = new URL("../../../../../examples/plugins/turn-auditor/plugin.json", import.meta.url);
  const entryUrl = new URL("../../../../../examples/plugins/turn-auditor/frontend/index.js", import.meta.url);
  const styleUrl = new URL("../../../../../examples/plugins/turn-auditor/frontend/style.css", import.meta.url);
  const manifest = JSON.parse(readFileSync(manifestUrl, "utf8")) as ExtensionManifest;
  const entryCode = readFileSync(entryUrl, "utf8");
  const styleCss = readFileSync(styleUrl, "utf8");

  unregisterPluginSlots(manifest.id);
  unregisterPluginPanels(manifest.id);
  clearToasts();

  const record = sampleExtension({
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    permissions: manifest.permissions,
    manifest,
  });

  const codeByBlobUrl = new Map<string, string>();
  const removedStyles: string[] = [];
  let openedPanel: string | null = null;
  let seq = 0;

  const loader = createPluginLoader({
    extensions: stubExtensionsApi({
      fetchAssetText: async (_id, path) => {
        if (path === "frontend/index.js") return entryCode;
        if (path === "frontend/style.css") return styleCss;
        throw new Error(`unexpected asset ${path}`);
      },
      callRpc: async <T = unknown>(_id: string, method: string) => {
        if (method === "getStats") {
          return {
            stats: {
              httpRequests: 2,
              turnsStarted: 1,
              turnsCompleted: 1,
              toolCalls: 3,
              blockedTools: 0,
              redactions: 1,
              eventsReceived: 4,
            },
            recentEvents: [],
            config: { tagPrompt: true, promptPrefix: "[TurnAuditor]", blockedToolPatterns: ["rm -rf /"], redactPatterns: ["SECRET_CANARY_TOKEN"] },
          } as T;
        }
        return {} as T;
      },
    }),
    hostCallbacks: {
      registerEventSubscription: () => () => undefined,
      getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
      onOpenPanel: (_pid, viewId) => {
        openedPanel = viewId;
      },
    },
    createBlobUrl: (code) => {
      const url = `blob:turn-auditor-${++seq}`;
      codeByBlobUrl.set(url, code);
      return url;
    },
    revokeBlobUrl: (url) => {
      codeByBlobUrl.delete(url);
    },
    injectStyle: (_pid, path) => () => removedStyles.push(path),
    importModule: (url) => {
      const code = codeByBlobUrl.get(url);
      assert.ok(code, `missing code for ${url}`);
      let bin = "";
      for (const byte of new TextEncoder().encode(code)) bin += String.fromCharCode(byte);
      const dataUrl = `data:text/javascript;base64,${btoa(bin)}`;
      return import(dataUrl);
    },
  });

  try {
    const ok = await loader.loadPlugin(record);
    assert.equal(ok, true);
    assert.equal(codeByBlobUrl.size, 0, "Blob URL must be revoked immediately after import");

    const headerHtml = renderToStaticMarkup(createElement(PluginSlot, { name: "header.actions", context: { projectId: "prj_1" } }));
    assert.match(headerHtml, /ta-pill/);
    assert.match(headerHtml, /Turn Auditor/);

    const turnFooterHtml = renderToStaticMarkup(
      createElement(PluginSlot, { name: "chat.turn.footer", context: { turnId: 12, projectId: "prj_1", sessionId: "ses_1" } }),
    );
    assert.match(turnFooterHtml, /ta-inline-badge/);
    assert.match(turnFooterHtml, /Audited/);

    const redactedHtml = renderToStaticMarkup(
      createElement(PluginSlot, {
        name: "chat.tool.result",
        context: { output: "token=[REDACTED_BY_TURN_AUDITOR]" },
        fallback: createElement("pre", null, "tool output"),
      }),
    );
    assert.match(redactedHtml, /tool output/);
    assert.match(redactedHtml, /Sensitive pattern redacted by Turn Auditor/);

    const panel = getPluginPanel(manifest.id, "inspector");
    assert.ok(panel);
    const panelEl = panel.render({ slot: "dock.panel", pluginId: manifest.id, viewId: "inspector", projectId: "prj_1" });
    const panelHtml = renderToStaticMarkup(createElement(() => panelEl as React.ReactElement));
    assert.match(panelHtml, /turn-auditor-inspector/);
    assert.match(panelHtml, /Turn Auditor/);
    assert.equal(openedPanel, null);

    loader.disposeAll();
    assert.deepEqual(removedStyles, ["frontend/style.css"]);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getSlotSnapshot("chat.turn.footer").length, 0);
    assert.equal(getSlotSnapshot("chat.tool.result").length, 0);
    assert.equal(getPluginPanel(manifest.id, "inspector"), undefined);
  } finally {
    loader.disposeAll();
    clearToasts();
  }
});

test("createPluginLoader concurrent reload race keeps v2 slots, panels, and styles when stale load #1 fails or resolves", async () => {
  clearToasts();
  unregisterPluginSlots("octo.reload");
  unregisterPluginPanels("octo.reload");

  let resolveImport1!: (mod: unknown) => void;
  let resolveActivate1!: () => void;
  let importCalls = 0;
  let deactivate1Calls = 0;
  const removedStyles: string[] = [];
  const errors: string[] = [];

  const v1 = sampleExtension({ id: "octo.reload", version: "1.0.0", updatedAt: "2026-12-08T00:00:00Z" });
  const v2 = sampleExtension({ id: "octo.reload", version: "2.0.0", updatedAt: "2026-12-08T00:01:00Z" });

  let styleSeq = 0;
  const activeStyles = new Set<string>();
  const sdk1Holder: { current: PluginContext | null } = { current: null };

  const loader = createPluginLoader({
    extensions: stubExtensionsApi({
      fetchAssetText: async (_id, path) => (path.endsWith(".css") ? `.s{color:red}` : `export const v = 1;`),
    }),
    hostCallbacks: {
      registerEventSubscription: () => () => undefined,
      getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
    },
    createBlobUrl: () => `blob:reload-${importCalls + 1}`,
    revokeBlobUrl: () => undefined,
    injectStyle: (_pid, path) => {
      const token = `${path}#${++styleSeq}`;
      activeStyles.add(token);
      return () => {
        activeStyles.delete(token);
        removedStyles.push(token);
      };
    },
    importModule: async () => {
      importCalls += 1;
      if (importCalls === 1) {
        return new Promise((resolve) => {
          resolveImport1 = resolve;
        });
      }
      if (importCalls === 2) {
        return {
          activate(sdk: PluginContext) {
            sdk.slots.register("header.actions", { id: "pill", render: () => "v2-pill" });
            sdk.slots.registerPanel({ id: "main", title: "Panel V2", render: () => "v2-panel" });
          },
        };
      }
      if (importCalls === 3) {
        return {
          activate(sdk: PluginContext) {
            sdk1Holder.current = sdk;
            sdk.slots.register("header.actions", { id: "pill", render: () => "v1-stale" });
            return new Promise<void>((resolve) => {
              resolveActivate1 = resolve;
            });
          },
          deactivate() {
            deactivate1Calls += 1;
          },
        };
      }
      return {
        activate(sdk: PluginContext) {
          sdk.slots.register("header.actions", { id: "pill", render: () => "v2-after-activate-race" });
          sdk.slots.registerPanel({ id: "main", title: "Panel V2 Again", render: () => "v2-panel-2" });
        },
      };
    },
    onError: (pid, err) => errors.push(`${pid}:${err.message}`),
  });

  try {
    // Case A: Stale load #1 pauses during importModule while load #2 completes; load #1 finishing must NOT call deactivate() or wipe v2.
    const load1 = loader.loadPlugin(v1);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    const ok2 = await loader.loadPlugin(v2);
    assert.equal(ok2, true);
    assert.equal(loader.isLoaded("octo.reload"), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    assert.equal(getPluginPanel("octo.reload", "main")?.title, "Panel V2");
    assert.deepEqual([...activeStyles], ["frontend/style.css#1", "frontend/style.css#2"]);

    resolveImport1({
      activate() {
        throw new Error("should not activate");
      },
      deactivate() {
        deactivate1Calls += 1;
      },
    });
    assert.equal(await load1, false);
    assert.equal(deactivate1Calls, 0, "deactivate() must not run when activate() never ran");
    assert.equal(loader.isLoaded("octo.reload"), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);
    assert.equal(getPluginPanel("octo.reload", "main")?.title, "Panel V2");
    assert.deepEqual([...activeStyles], ["frontend/style.css#2"], "only load #1's style element is removed");
    assert.deepEqual(errors, []);

    // Case B: Stale load #3 pauses inside activate(), superseded by load #4, then resumes and tries to register a same-id slot.
    loader.unloadPlugin("octo.reload");
    const load3 = loader.loadPlugin(v1);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    const ok4 = await loader.loadPlugin(v2);
    assert.equal(ok4, true);

    // Even if stale load #3's activate resumes and attempts to register a slot before returning, disposed SDK ignores it.
    sdk1Holder.current?.slots.register("header.actions", { id: "pill", render: () => "overwrite-attempt" });
    resolveActivate1();
    assert.equal(await load3, false);

    assert.equal(loader.isLoaded("octo.reload"), true);
    const slots = getSlotSnapshot("header.actions");
    assert.equal(slots.length, 1);
    assert.equal(slots[0]?.render({ slot: "header.actions" }), "v2-after-activate-race");
    assert.equal(getPluginPanel("octo.reload", "main")?.title, "Panel V2 Again");
    assert.deepEqual([...activeStyles], ["frontend/style.css#4"]);
  } finally {
    loader.disposeAll();
    clearToasts();
  }
});

test("createPluginSdk ignores side-effecting calls after dispose()", async () => {
  clearToasts();
  unregisterPluginSlots("octo.disposed");
  unregisterPluginPanels("octo.disposed");

  let emitCalls = 0;
  let rpcCalls = 0;
  let getConfigCalls = 0;
  let setConfigCalls = 0;
  let eventSubCalls = 0;
  let workspaceSubCalls = 0;
  let openedPanels = 0;
  let closedPanels = 0;

  const { sdk, dispose } = createPluginSdk(sampleExtension({ id: "octo.disposed" }), {
    extensions: stubExtensionsApi({
      emitEvent: async (id, input) => {
        emitCalls += 1;
        return {
          eventId: "ev_1",
          seq: 1,
          type: input.type as `ext.${string}`,
          source: `plugin:${id}`,
          timestamp: "2026-12-08T00:00:00Z",
          payload: input.payload,
        };
      },
      callRpc: async <T = unknown>() => {
        rpcCalls += 1;
        return {} as T;
      },
      getConfig: async () => {
        getConfigCalls += 1;
        return { config: {} };
      },
      setConfig: async (_id, config) => {
        setConfigCalls += 1;
        return sampleExtension({ id: "octo.disposed", config });
      },
    }),
    registerEventSubscription: () => {
      eventSubCalls += 1;
      return () => undefined;
    },
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: null, theme: "dark", health: "online" }),
    subscribeWorkspace: () => {
      workspaceSubCalls += 1;
      return () => undefined;
    },
    onOpenPanel: () => {
      openedPanels += 1;
    },
    onClosePanel: () => {
      closedPanels += 1;
    },
  });

  dispose();

  try {
    sdk.slots.register("header.actions", { id: "late", render: () => "late" });
    sdk.slots.registerPanel({ id: "late", title: "Late", render: () => "late" });
    sdk.events.subscribe("harness.*", () => undefined);
    sdk.workspace.subscribe(() => undefined);
    const toastId = sdk.ui.toast("should not appear");
    sdk.ui.openPanel("late");
    sdk.ui.closePanel("late");

    const isNotActiveErr = (err: unknown): boolean => err instanceof Error && err.message.includes("not active");
    await assert.rejects(sdk.events.emit("done"), isNotActiveErr);
    await assert.rejects(sdk.api.callRpc("ping"), isNotActiveErr);
    await assert.rejects(sdk.api.getConfig(), isNotActiveErr);
    await assert.rejects(sdk.api.setConfig({ x: 1 }), isNotActiveErr);

    assert.equal(toastId, "");
    assert.equal(getToastsSnapshot().length, 0);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
    assert.equal(getPluginPanel("octo.disposed", "late"), undefined);
    assert.equal(emitCalls, 0);
    assert.equal(rpcCalls, 0);
    assert.equal(getConfigCalls, 0);
    assert.equal(setConfigCalls, 0);
    assert.equal(eventSubCalls, 0);
    assert.equal(workspaceSubCalls, 0);
    assert.equal(openedPanels, 0);
    assert.equal(closedPanels, 0);
  } finally {
    clearToasts();
  }
});

test("createPluginLoader invokes { dispose() } returned by activate(sdk) once on unload", async () => {
  unregisterPluginSlots("octo.disposable");
  unregisterPluginPanels("octo.disposable");

  let disposeCalls = 0;
  let deactivateCalls = 0;
  const record = sampleExtension({ id: "octo.disposable" });
  const loader = createPluginLoader({
    extensions: stubExtensionsApi(),
    hostCallbacks: {
      registerEventSubscription: () => () => undefined,
      getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
    },
    createBlobUrl: () => "blob:disposable-1",
    revokeBlobUrl: () => undefined,
    injectStyle: () => () => undefined,
    importModule: async () => ({
      activate(sdk: PluginContext) {
        sdk.slots.register("header.actions", { id: "d", render: () => "ok" });
        return {
          dispose() {
            disposeCalls += 1;
          },
        };
      },
      deactivate() {
        deactivateCalls += 1;
      },
    }),
  });

  try {
    assert.equal(await loader.loadPlugin(record), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);

    loader.unloadPlugin("octo.disposable");
    loader.unloadPlugin("octo.disposable");
    assert.equal(disposeCalls, 1);
    assert.equal(deactivateCalls, 1);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
  } finally {
    loader.disposeAll();
  }
});

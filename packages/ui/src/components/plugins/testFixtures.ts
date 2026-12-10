import type { ExtensionRecord, ExtensionsApi } from "@octo/agent-client";

/** Shared doubles for the plugin loader / runtime host tests. */

/** A plugin record with every frontend, event, config and RPC permission granted. */
export function sampleExtension(over: Partial<ExtensionRecord> = {}): ExtensionRecord {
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

/** An `ExtensionsApi` stub around `sampleExtension()`; `over` replaces single methods. */
export function stubExtensionsApi(over: Partial<ExtensionsApi> = {}): ExtensionsApi {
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

/** A plugin record with the frontend (slots, panel, toast) and event subscribe permissions. */
export function makeExtension(over: Partial<ExtensionRecord> = {}): ExtensionRecord {
  const id = over.id ?? "octo.sample";
  return {
    id,
    name: "Sample Plugin",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions: ["ui:slots", "ui:panel", "ui:toast", "events:subscribe"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id,
      name: "Sample Plugin",
      version: "1.0.0",
      permissions: ["ui:slots", "ui:panel", "ui:toast", "events:subscribe"],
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

/** Lets queued microtasks and one macrotask run. */
export async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
}

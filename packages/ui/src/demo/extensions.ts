import {
  BridgeError,
  type ExtensionManifest,
  type ExtensionRecord,
  type ExtensionsApi,
  type PluginEventEnvelope,
  type PluginEventType,
} from "@octo/agent-client";
import { clone } from "./store";

type StoredDemoExtension = {
  record: ExtensionRecord;
  assets: Map<string, string>;
  stats: {
    httpRequests: number;
    turnsStarted: number;
    turnsCompleted: number;
    toolCalls: number;
    blockedTools: number;
    redactions: number;
    eventsReceived: number;
  };
};

const DEMO_ENTRY_JS = `
export function activate(sdk) {
  const h = sdk.react.createElement;
  sdk.slots.register("header.actions", {
    id: "demo-auditor-pill",
    order: 100,
    render: () =>
      h(
        "button",
        {
          type: "button",
          className: "demo-ta-pill",
          onClick: () => sdk.ui.openPanel("inspector"),
        },
        "Turn Auditor",
      ),
  });
  sdk.slots.registerPanel({
    id: "inspector",
    title: "Turn Auditor",
    render: () =>
      h(
        "div",
        { className: "demo-ta-panel" },
        h("h2", null, "Turn Auditor (Demo)"),
        h("p", null, "Demo plugin runtime panel running via Blob ESM + host React 19."),
        h(
          "button",
          {
            type: "button",
            className: "demo-ta-btn",
            onClick: () =>
              sdk.ui.toast({
                title: "Turn Auditor",
                message: "Demo toast emitted from plugin panel.",
                tone: "success",
              }),
          },
          "Test Toast",
        ),
      ),
  });
}
`;

const DEMO_STYLE_CSS = `
.demo-ta-pill {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border-radius: 9999px;
  border: 1px solid var(--octo-line);
  background: var(--octo-btn-bg);
  color: var(--octo-fg-2);
  font-size: 12px;
  cursor: pointer;
}
.demo-ta-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  color: var(--octo-fg);
}
.demo-ta-btn {
  align-self: flex-start;
  height: 28px;
  padding: 0 12px;
  border-radius: 6px;
  border: 1px solid var(--octo-line);
  background: var(--octo-btn-bg);
  color: var(--octo-fg);
  font-size: 12px;
  cursor: pointer;
}
`;

const DEMO_CONFIG_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    tagPrompt: {
      type: "boolean",
      title: "Tag System Prompt",
      description: "Append an audit note to extraSystemPrompt and mark turn metadata as audited.",
      default: true,
    },
    promptPrefix: {
      type: "string",
      title: "Prompt Prefix",
      description: "Prefix string added to extraSystemPrompt notes when prompt tagging is enabled.",
      default: "[TurnAuditor]",
    },
    blockedToolPatterns: {
      type: "array",
      title: "Blocked Tool Patterns",
      description: "Substrings checked against tool names and serialized arguments.",
      items: { type: "string" },
      default: ["rm -rf /"],
    },
    redactPatterns: {
      type: "array",
      title: "Redact Output Patterns",
      description: "Sensitive tokens replaced in tool execution outputs.",
      items: { type: "string" },
      default: ["SECRET_CANARY_TOKEN"],
    },
  },
};

function seedDemoExtension(): StoredDemoExtension {
  const manifest: ExtensionManifest = {
    apiVersion: "octo.plugin/v1",
    id: "octo.turn-auditor",
    name: "Turn Auditor",
    version: "1.0.0",
    description: "Audits turns, enforces tool policies, redacts sensitive tokens, and renders live inspector telemetry.",
    permissions: [
      "middleware:http.request",
      "middleware:harness.beforeTurn",
      "middleware:harness.afterTurn",
      "middleware:harness.beforeToolCall",
      "middleware:harness.afterToolCall",
      "events:subscribe",
      "events:emit",
      "ui:slots",
      "ui:toast",
      "ui:panel",
      "config:read",
      "rpc:handle",
    ],
    backend: {
      runtime: "process",
      command: "node",
      args: ["backend/index.mjs"],
      timeoutMs: 3000,
      configSchema: "backend/config.schema.json",
      defaults: {
        tagPrompt: true,
        promptPrefix: "[TurnAuditor]",
        blockedToolPatterns: ["rm -rf /"],
        redactPatterns: ["SECRET_CANARY_TOKEN"],
      },
    },
    frontend: {
      entry: "frontend/index.js",
      styles: ["frontend/style.css"],
      slots: ["header.actions", "chat.turn.footer", "chat.tool.result", "dock.panel"],
      panels: [{ id: "inspector", title: "Turn Auditor" }],
    },
    subscribedEvents: ["session.created", "harness.turn.started", "harness.tool.executed", "harness.turn.completed"],
    middlewareHooks: [
      { hook: "http.request", priority: 100, timeoutMs: 1000, failMode: "open" },
      { hook: "harness.beforeTurn", priority: 100, timeoutMs: 1500, failMode: "open" },
      { hook: "harness.beforeToolCall", priority: 50, timeoutMs: 1500, failMode: "open" },
      { hook: "harness.afterToolCall", priority: 100, timeoutMs: 1500, failMode: "open" },
      { hook: "harness.afterTurn", priority: 100, timeoutMs: 1500, failMode: "open" },
    ],
  };

  const now = new Date().toISOString();
  return {
    record: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      ...(manifest.description ? { description: manifest.description } : {}),
      status: "disabled",
      enabled: false,
      permissions: manifest.permissions,
      manifest,
      config: { ...(manifest.backend?.defaults ?? {}) },
      configSchema: clone(DEMO_CONFIG_SCHEMA),
      installedAt: now,
      updatedAt: now,
    },
    assets: new Map<string, string>([
      ["frontend/index.js", DEMO_ENTRY_JS],
      ["frontend/style.css", DEMO_STYLE_CSS],
    ]),
    stats: {
      httpRequests: 0,
      turnsStarted: 0,
      turnsCompleted: 0,
      toolCalls: 0,
      blockedTools: 0,
      redactions: 0,
      eventsReceived: 0,
    },
  };
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new BridgeError(400, "zip_invalid", "deflate-compressed zip entries require browser DecompressionStream support");
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

async function extractZipEntries(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new BridgeError(400, "zip_invalid", "invalid zip archive: missing central directory");

  const entryCount = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const dec = new TextDecoder();
  const out = new Map<string, Uint8Array>();

  for (let i = 0; i < entryCount; i += 1) {
    if (cdOffset + 46 > bytes.byteLength || view.getUint32(cdOffset, true) !== 0x02014b50) {
      throw new BridgeError(400, "zip_invalid", "invalid zip central directory header");
    }
    const method = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localOffset = view.getUint32(cdOffset + 42, true);
    if (cdOffset + 46 + nameLen + extraLen + commentLen > bytes.byteLength) {
      throw new BridgeError(400, "zip_invalid", "invalid zip central directory entry bounds");
    }
    const name = dec.decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
      throw new BridgeError(400, "zip_path_traversal", `unsafe path "${name}" in zip archive`);
    }
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw new BridgeError(400, "zip_invalid", `invalid zip local header for "${name}"`);
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart > bytes.byteLength || compressedSize > bytes.byteLength - dataStart) {
      throw new BridgeError(400, "zip_invalid", `invalid zip data bounds for "${name}"`);
    }
    const rawSlice = bytes.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) {
      out.set(name, rawSlice);
    } else if (method === 8) {
      out.set(name, await inflateRaw(rawSlice));
    } else {
      throw new BridgeError(400, "zip_invalid", `unsupported zip compression method ${method}`);
    }
  }
  return out;
}

function cleanAssetPath(raw: string): string {
  const cleaned = raw.replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\\")) {
    throw new BridgeError(400, "permission_denied", `invalid asset path "${raw}"`);
  }
  return cleaned;
}

function isValidManifestRecord(value: unknown): value is ExtensionManifest {
  if (typeof value !== "object" || value === null) return false;
  return (
    "apiVersion" in value &&
    value.apiVersion === "octo.plugin/v1" &&
    "id" in value &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name.length > 0 &&
    "version" in value &&
    typeof value.version === "string" &&
    value.version.length > 0
  );
}

export function createDemoExtensions(pluginsOn: boolean, delay: () => Promise<unknown>): ExtensionsApi {
  const store = new Map<string, StoredDemoExtension>();
  if (pluginsOn) {
    const seeded = seedDemoExtension();
    store.set(seeded.record.id, seeded);
    const showErrDemo = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("plugin_error") === "1";
    if (showErrDemo) {
      const now = new Date().toISOString();
      const badManifest: ExtensionManifest = {
        apiVersion: "octo.plugin/v1",
        id: "octo.unverified-slots",
        name: "Unverified Slot Widget",
        version: "0.4.1",
        description: "Example extension whose manifest omits required frontend slot and event permissions.",
        permissions: ["config:read"],
        frontend: { entry: "frontend/index.js", slots: ["header.actions"], panels: [{ id: "panel", title: "Widget" }] },
        subscribedEvents: ["harness.turn.completed"],
      };
      store.set(badManifest.id, {
        record: {
          id: badManifest.id,
          name: badManifest.name,
          version: badManifest.version,
          apiVersion: badManifest.apiVersion,
          ...(badManifest.description ? { description: badManifest.description } : {}),
          status: "error",
          enabled: false,
          permissions: badManifest.permissions,
          manifest: badManifest,
          config: {},
          installedAt: now,
          updatedAt: now,
          lastError: 'Missing required permissions: "ui:slots", "ui:panel", "events:subscribe"',
          validationErrors: [
            'frontend.slots requires "ui:slots" permission',
            'frontend.panels requires "ui:panel" permission',
            'subscribedEvents requires "events:subscribe" permission',
          ],
        },
        assets: new Map(),
        stats: { httpRequests: 0, turnsStarted: 0, turnsCompleted: 0, toolCalls: 0, blockedTools: 0, redactions: 0, eventsReceived: 0 },
      });
    }
  }

  let seq = 0;
  const listeners = new Set<(env: PluginEventEnvelope) => void>();

  const emitBus = (
    type: PluginEventType,
    source: string,
    payload: unknown,
    opts?: { projectId?: string; sessionId?: string; correlationId?: string },
  ): PluginEventEnvelope => {
    seq += 1;
    const env = {
      eventId: `demo-ev-${seq}`,
      seq,
      type,
      source,
      timestamp: new Date().toISOString(),
      ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}),
      payload,
    } as PluginEventEnvelope;
    for (const cb of [...listeners]) cb(clone(env));
    return env;
  };

  const getEntry = (id: string): StoredDemoExtension => {
    const entry = store.get(id);
    if (!entry) throw new BridgeError(404, "not_found", `plugin "${id}" not found`);
    return entry;
  };

  return {
    list: async () => {
      await delay();
      return [...store.values()].map((e) => clone(e.record)).sort((a, b) => a.id.localeCompare(b.id));
    },
    get: async (id) => {
      await delay();
      return clone(getEntry(id).record);
    },
    installZip: async (bytes, opts) => {
      await delay();
      const entries = await extractZipEntries(bytes);
      const manifestRaw = entries.get("plugin.json");
      if (!manifestRaw) {
        throw new BridgeError(400, "manifest_invalid", "plugin.json not found at archive root");
      }
      let parsedManifest: unknown;
      try {
        parsedManifest = JSON.parse(new TextDecoder().decode(manifestRaw));
      } catch {
        throw new BridgeError(400, "manifest_invalid", "plugin.json contains invalid JSON");
      }
      if (!isValidManifestRecord(parsedManifest)) {
        throw new BridgeError(400, "manifest_invalid", "plugin.json missing required fields (apiVersion, id, name, version)");
      }
      const manifest = parsedManifest;
      const dec = new TextDecoder();
      const assets = new Map<string, string>();
      for (const [path, content] of entries) {
        if (path.startsWith("frontend/")) {
          assets.set(path, dec.decode(content));
        }
      }
      let configSchema: Record<string, unknown> | undefined;
      if (manifest.backend?.configSchema) {
        const schemaBytes = entries.get(manifest.backend.configSchema);
        if (schemaBytes) {
          let parsedSchema: unknown;
          try {
            parsedSchema = JSON.parse(dec.decode(schemaBytes));
          } catch {
            throw new BridgeError(400, "manifest_invalid", `configSchema "${manifest.backend.configSchema}" contains invalid JSON`);
          }
          if (typeof parsedSchema !== "object" || parsedSchema === null || Array.isArray(parsedSchema)) {
            throw new BridgeError(400, "manifest_invalid", `configSchema "${manifest.backend.configSchema}" must be a JSON object`);
          }
          configSchema = parsedSchema as Record<string, unknown>;
        }
      }
      const enable = opts?.enable === true;
      const prev = store.get(manifest.id);
      const now = new Date().toISOString();
      const record: ExtensionRecord = {
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        apiVersion: manifest.apiVersion,
        ...(manifest.description ? { description: manifest.description } : {}),
        ...(manifest.author ? { author: manifest.author } : {}),
        status: enable ? "active" : "installed",
        enabled: enable,
        permissions: Array.isArray(manifest.permissions) ? [...manifest.permissions] : [],
        manifest,
        config: { ...(manifest.backend?.defaults ?? {}), ...(prev?.record.config ?? {}) },
        ...(configSchema ? { configSchema } : {}),
        installedAt: prev?.record.installedAt ?? now,
        updatedAt: now,
      };
      store.set(record.id, {
        record,
        assets,
        stats: prev?.stats ?? {
          httpRequests: 0,
          turnsStarted: 0,
          turnsCompleted: 0,
          toolCalls: 0,
          blockedTools: 0,
          redactions: 0,
          eventsReceived: 0,
        },
      });
      emitBus("plugin.installed", "host", { id: record.id, version: record.version, extension: clone(record) });
      if (enable) {
        emitBus("plugin.activated", "host", { id: record.id, version: record.version, extension: clone(record) });
      }
      return clone(record);
    },
    enable: async (id) => {
      await delay();
      const entry = getEntry(id);
      entry.record = {
        ...entry.record,
        status: "active",
        enabled: true,
        updatedAt: new Date().toISOString(),
      };
      emitBus("plugin.activated", "host", { id: entry.record.id, version: entry.record.version, extension: clone(entry.record) });
      return clone(entry.record);
    },
    disable: async (id) => {
      await delay();
      const entry = getEntry(id);
      entry.record = {
        ...entry.record,
        status: "disabled",
        enabled: false,
        updatedAt: new Date().toISOString(),
      };
      emitBus("plugin.deactivated", "host", { id: entry.record.id, version: entry.record.version, extension: clone(entry.record) });
      return clone(entry.record);
    },
    uninstall: async (id) => {
      await delay();
      const entry = getEntry(id);
      store.delete(id);
      emitBus("plugin.uninstalled", "host", { id: entry.record.id, version: entry.record.version });
      return { deleted: true, id };
    },
    getConfig: async (id) => {
      await delay();
      const entry = getEntry(id);
      return {
        config: clone(entry.record.config),
        ...(entry.record.configSchema ? { schema: clone(entry.record.configSchema) } : {}),
      };
    },
    setConfig: async (id, config) => {
      await delay();
      const entry = getEntry(id);
      entry.record = {
        ...entry.record,
        config: clone(config),
        updatedAt: new Date().toISOString(),
      };
      emitBus("plugin.config.updated", "host", { id: entry.record.id, config: clone(config) });
      return clone(entry.record);
    },
    fetchAssetText: async (id, assetPath) => {
      await delay();
      const entry = getEntry(id);
      const clean = cleanAssetPath(assetPath);
      const asset = entry.assets.get(clean);
      if (asset === undefined) {
        throw new BridgeError(404, "not_found", `asset "${clean}" not found in plugin "${id}"`);
      }
      return asset;
    },
    callRpc: async <T = unknown>(id: string, method: string): Promise<T> => {
      await delay();
      const entry = getEntry(id);
      if (method === "getStats") {
        return { stats: { ...entry.stats }, recentEvents: [], config: clone(entry.record.config) } as T;
      }
      if (method === "resetStats") {
        entry.stats = {
          httpRequests: 0,
          turnsStarted: 0,
          turnsCompleted: 0,
          toolCalls: 0,
          blockedTools: 0,
          redactions: 0,
          eventsReceived: 0,
        };
        return { stats: { ...entry.stats } } as T;
      }
      throw new BridgeError(404, "not_found", `unknown rpc method "${method}"`);
    },
    emitEvent: async (id, input) => {
      await delay();
      getEntry(id);
      return emitBus(input.type as PluginEventType, `plugin:${id}`, input.payload, {
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.correlationId !== undefined ? { correlationId: input.correlationId } : {}),
      });
    },
    reportError: async (id, input) => {
      await delay();
      const entry = getEntry(id);
      entry.record = {
        ...entry.record,
        status: "error",
        enabled: false,
        lastError: input.error,
        ...(input.validationErrors ? { validationErrors: [...input.validationErrors] } : {}),
        updatedAt: new Date().toISOString(),
      };
      emitBus("plugin.error", "host", { id: entry.record.id, pluginId: entry.record.id, error: input.error });
      return clone(entry.record);
    },
    subscribeEvents: (onEvent, _onError, onOpen) => {
      listeners.add(onEvent);
      onOpen?.();
      return () => {
        listeners.delete(onEvent);
      };
    },
  };
}

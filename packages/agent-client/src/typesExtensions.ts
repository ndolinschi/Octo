/**
 * Runtime extension (`.zip`-installable plugin) contracts: manifest, lifecycle record, event bus envelopes, and Bridge API.
 * Mirrors `apps/harness/internal/extensions` and `apps/harness/internal/eventbus`.
 */

import type { BridgeError } from "./client";
import type { ModeSpec } from "./typesModes";
import type { BlockedToolCall } from "./typesToolGuard";

export type ExtensionSlotName = "sidebar.section" | "header.actions" | "chat.tool.result" | "chat.turn.footer" | "dock.panel" | "settings.plugin";

export type ExtensionPermission =
  | "middleware:http.request"
  | "middleware:http.response"
  | "middleware:rpc.request"
  | "middleware:rpc.response"
  | "middleware:harness.beforeTurn"
  | "middleware:harness.afterTurn"
  | "middleware:harness.beforeToolCall"
  | "middleware:harness.afterToolCall"
  | "middleware:hardGate"
  | "events:subscribe"
  | "events:emit"
  | "ui:slots"
  | "ui:toast"
  | "ui:modal"
  | "ui:panel"
  | "config:read"
  | "config:write"
  | "rpc:handle"
  | "tools:provide";

export type ExtensionStatus = "installed" | "active" | "disabled" | "error";

export type ExtensionHookSpec = {
  hook: string;
  priority?: number;
  timeoutMs?: number;
  failMode?: "open" | "closed";
};

export type ExtensionPanelSpec = {
  id: string;
  title: string;
  icon?: string;
};

export type ExtensionToolSpec = {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  readOnly?: boolean;
  timeoutMs?: number;
};

export type ExtensionBackendSpec = {
  runtime: "process";
  command: string;
  args?: string[];
  timeoutMs?: number;
  configSchema?: string;
  defaults?: Record<string, unknown>;
};

export type ExtensionFrontendSpec = {
  entry: string;
  styles?: string[];
  slots?: ExtensionSlotName[];
  panels?: ExtensionPanelSpec[];
};

export type ExtensionManifest = {
  apiVersion: "octo.plugin/v1";
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  permissions: ExtensionPermission[];
  backend?: ExtensionBackendSpec;
  frontend?: ExtensionFrontendSpec;
  subscribedEvents?: string[];
  middlewareHooks?: ExtensionHookSpec[];
  modes?: ModeSpec[];
  tools?: ExtensionToolSpec[];
};

export type ExtensionRecord = {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  description?: string;
  author?: string;
  status: ExtensionStatus;
  enabled: boolean;
  permissions: ExtensionPermission[];
  manifest: ExtensionManifest;
  config: Record<string, unknown>;
  configSchema?: Record<string, unknown>;
  installedAt: string;
  updatedAt: string;
  lastError?: string;
  validationErrors?: string[];
};

export type PluginEventBase<TType extends string, TPayload> = {
  eventId: string;
  seq: number;
  type: TType;
  source: string;
  timestamp: string;
  correlationId?: string;
  projectId?: string;
  sessionId?: string;
  payload: TPayload;
};

export type PluginLifecyclePayload = {
  id?: string;
  pluginId?: string;
  version?: string;
  reason?: string;
  extension?: ExtensionRecord;
  [key: string]: unknown;
};

export type PluginErrorPayload = {
  id?: string;
  pluginId?: string;
  hook?: string;
  error?: string;
  message?: string;
  [key: string]: unknown;
};

export type PluginConfigUpdatedPayload = {
  id?: string;
  pluginId?: string;
  config?: Record<string, unknown>;
  [key: string]: unknown;
};

export type HarnessSessionCreatedPayload = {
  session?: unknown;
  sessionId?: string;
  kind?: string;
  [key: string]: unknown;
};

export type HarnessTurnStartedPayload = {
  turnId?: number;
  agentId?: string;
  model?: string;
  mode?: string;
  prompt?: string;
  isAcp?: boolean;
  [key: string]: unknown;
};

export type HarnessStreamChunkPayload = {
  turnId?: number;
  agentId?: string;
  text?: string;
  kind?: string;
  [key: string]: unknown;
};

export type HarnessToolExecutedPayload = {
  turnId?: number;
  agentId?: string;
  toolUseId?: string;
  toolName?: string;
  readonly input?: unknown;
  durationMs?: number;
  isError?: boolean;
  source?: string;
  [key: string]: unknown;
};

/** Payload of `harness.tool.blocked` on the extensions event stream. */
export type HarnessToolBlockedPayload = BlockedToolCall;

export type HarnessTurnCompletedPayload = {
  turnId?: number;
  agentId?: string;
  status?: string;
  error?: string;
  durationMs?: number;
  usage?: unknown;
  [key: string]: unknown;
};

export type PluginEventEnvelope =
  | PluginEventBase<"plugin.installed", PluginLifecyclePayload>
  | PluginEventBase<"plugin.activated", PluginLifecyclePayload>
  | PluginEventBase<"plugin.deactivated", PluginLifecyclePayload>
  | PluginEventBase<"plugin.uninstalled", PluginLifecyclePayload>
  | PluginEventBase<"plugin.error", PluginErrorPayload>
  | PluginEventBase<"plugin.config.updated", PluginConfigUpdatedPayload>
  | PluginEventBase<"modes.updated", Record<string, unknown>>
  | PluginEventBase<"session.created", HarnessSessionCreatedPayload>
  | PluginEventBase<"harness.turn.started", HarnessTurnStartedPayload>
  | PluginEventBase<"harness.stream.chunk", HarnessStreamChunkPayload>
  | PluginEventBase<"harness.tool.executed", HarnessToolExecutedPayload>
  | PluginEventBase<"harness.tool.blocked", HarnessToolBlockedPayload>
  | PluginEventBase<"harness.turn.completed", HarnessTurnCompletedPayload>
  | PluginEventBase<`ext.${string}`, unknown>;

export type PluginEventType = PluginEventEnvelope["type"];

export const CORE_PLUGIN_EVENT_TYPES = [
  "plugin.installed",
  "plugin.activated",
  "plugin.deactivated",
  "plugin.uninstalled",
  "plugin.error",
  "plugin.config.updated",
  "modes.updated",
  "session.created",
  "harness.turn.started",
  "harness.stream.chunk",
  "harness.tool.executed",
  "harness.tool.blocked",
  "harness.turn.completed",
] as const;

export type EmitPluginEventInput = {
  type: string;
  projectId?: string;
  sessionId?: string;
  correlationId?: string;
  payload?: unknown;
};

export type ReportPluginErrorInput = {
  error: string;
  validationErrors?: string[];
};

export interface ExtensionsApi {
  list(): Promise<ExtensionRecord[]>;
  get(id: string): Promise<ExtensionRecord>;
  installZip(bytes: Uint8Array, opts?: { enable?: boolean }): Promise<ExtensionRecord>;
  enable(id: string): Promise<ExtensionRecord>;
  disable(id: string): Promise<ExtensionRecord>;
  uninstall(id: string): Promise<{ deleted: true; id: string }>;
  getConfig(id: string): Promise<{ config: Record<string, unknown>; schema?: Record<string, unknown> }>;
  setConfig(id: string, config: Record<string, unknown>): Promise<ExtensionRecord>;
  fetchAssetText(id: string, assetPath: string): Promise<string>;
  callRpc<T = unknown>(id: string, method: string, params?: unknown): Promise<T>;
  emitEvent(id: string, input: EmitPluginEventInput): Promise<PluginEventEnvelope>;
  reportError?(id: string, input: ReportPluginErrorInput): Promise<ExtensionRecord>;
  subscribeEvents(onEvent: (event: PluginEventEnvelope) => void, onError?: (err: BridgeError) => void, onOpen?: () => void): () => void;
}

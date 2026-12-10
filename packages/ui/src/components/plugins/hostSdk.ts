import type { ExtensionPermission, ExtensionRecord, ExtensionSlotName, ExtensionsApi, PluginEventEnvelope } from "@octo/agent-client";
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as JsxRuntime from "react/jsx-runtime";
import { isExtensionSlotName, registerSlotContribution, type PluginSlotContext } from "../../state/pluginSlots";
import { registerPluginPanel } from "../../state/pluginTabs";
import { pushToast, type ToastToneInput } from "../../state/toasts";

export type OctoPluginHostBridge = {
  readonly version: 1;
  readonly react: typeof React;
  readonly jsxRuntime: typeof JsxRuntime;
  readonly reactDom: typeof ReactDOM;
};

declare global {
  var __OCTO_PLUGIN_HOST__: OctoPluginHostBridge | undefined;
}

const HOST_BRIDGE: OctoPluginHostBridge = Object.freeze({
  version: 1,
  react: React,
  jsxRuntime: JsxRuntime,
  reactDom: ReactDOM,
});

/** Exposes the host's single React 19 instance so plugins never bundle or duplicate React. */
export function ensurePluginHostBridge(): OctoPluginHostBridge {
  globalThis.__OCTO_PLUGIN_HOST__ ??= HOST_BRIDGE;
  return globalThis.__OCTO_PLUGIN_HOST__;
}

const MAX_TOPIC_LEN = 256;

function isTopicToken(s: string): boolean {
  if (s.length === 0 || s.startsWith(".") || s.endsWith(".") || s.includes("..")) return false;
  return /^[a-zA-Z0-9._-]+$/.test(s);
}

/** Validates an event subscription pattern (`*`, exact topic, or `prefix.*`). */
export function isValidTopicPattern(pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.length === 0 || pattern.length > MAX_TOPIC_LEN) return false;
  if (pattern.endsWith(".*")) {
    return isTopicToken(pattern.slice(0, -2));
  }
  return isTopicToken(pattern);
}

/** Validates a plugin-emitted topic (`ext.<pluginId>.<suffix>`). */
export function isValidPluginTopic(pluginId: string, topic: string): boolean {
  if (!isTopicToken(pluginId) || topic.length > MAX_TOPIC_LEN) return false;
  const prefix = `ext.${pluginId}.`;
  if (!topic.startsWith(prefix)) return false;
  return isTopicToken(topic.slice(prefix.length));
}

/** Matches an event topic against a subscription pattern (`*`, `prefix.*`, or exact match). */
export function matchTopicPattern(pattern: string, topic: string): boolean {
  if (!pattern || !topic) return false;
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1);
    return topic.startsWith(prefix) && topic.length > prefix.length;
  }
  return pattern === topic;
}

export type PluginWorkspaceSnapshot = {
  readonly projectId: string | null;
  readonly sessionId: string | null;
  readonly theme: string;
  readonly health: string;
};

export type PluginSlotRenderFn = (ctx: PluginSlotContext) => unknown;

export type PluginSlotContributionConfig = {
  id?: string | undefined;
  order?: number | undefined;
  priority?: number | undefined;
  render: PluginSlotRenderFn;
};

export type PluginPanelConfig = {
  id: string;
  title: string;
  icon?: string | undefined;
  render: PluginSlotRenderFn;
};

export type PluginToastArgs = {
  title?: string | undefined;
  message: string;
  tone?: ToastToneInput | undefined;
  durationMs?: number | undefined;
};

export type PluginEmitOptions = {
  projectId?: string | undefined;
  sessionId?: string | undefined;
  correlationId?: string | undefined;
};

export type PluginContext = {
  readonly pluginId: string;
  readonly version: string;
  readonly apiVersion: "octo.plugin/v1";
  readonly react: typeof React;
  readonly slots: {
    register(
      slot: ExtensionSlotName,
      specOrRender: PluginSlotContributionConfig | PluginSlotRenderFn,
      opts?: { id?: string | undefined; order?: number | undefined; priority?: number | undefined },
    ): () => void;
    registerPanel(panel: PluginPanelConfig): () => void;
  };
  readonly events: {
    subscribe(topicPattern: string, handler: (event: PluginEventEnvelope) => void): () => void;
    emit(eventName: string, payload?: unknown, opts?: PluginEmitOptions): Promise<PluginEventEnvelope>;
  };
  readonly api: {
    callRpc<T = unknown>(method: string, params?: unknown): Promise<T>;
    getConfig(): Promise<Record<string, unknown>>;
    setConfig(config: Record<string, unknown>): Promise<ExtensionRecord>;
  };
  readonly ui: {
    toast(messageOrArgs: string | PluginToastArgs, opts?: Omit<PluginToastArgs, "message">): string;
    openPanel(panelId: string): void;
    closePanel(panelId: string): void;
  };
  readonly workspace: {
    getSnapshot(): PluginWorkspaceSnapshot;
    subscribe(cb: (snapshot: PluginWorkspaceSnapshot) => void): () => void;
  };
  readonly theme: {
    tokens(): Record<string, string>;
  };
};

export type PluginSdkHostCallbacks = {
  extensions: ExtensionsApi;
  registerEventSubscription(pluginId: string, pattern: string, handler: (event: PluginEventEnvelope) => void): () => void;
  getWorkspaceSnapshot(): PluginWorkspaceSnapshot;
  subscribeWorkspace(cb: (snapshot: PluginWorkspaceSnapshot) => void): () => void;
  onOpenPanel?: ((pluginId: string, panelId: string) => void) | undefined;
  onClosePanel?: ((pluginId: string, panelId: string) => void) | undefined;
};

const CORE_THEME_TOKENS: readonly string[] = [
  "--octo-window",
  "--octo-panel",
  "--octo-raised",
  "--octo-overlay",
  "--octo-code-bg",
  "--octo-hover",
  "--octo-active",
  "--octo-line",
  "--octo-line-strong",
  "--octo-line-hover",
  "--octo-fg",
  "--octo-fg-2",
  "--octo-fg-3",
  "--octo-accent",
  "--octo-link",
  "--octo-ok",
  "--octo-err",
  "--octo-warn",
  "--octo-primary",
  "--octo-primary-fg",
  "--octo-focus",
  "--octo-shadow-card",
  "--octo-shadow-pop",
];

function readThemeTokens(): Record<string, string> {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return {};
  const style = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (let i = 0; i < style.length; i += 1) {
    const prop = style.item(i);
    if (prop.startsWith("--octo-")) {
      const value = style.getPropertyValue(prop).trim();
      if (value) out[prop] = value;
    }
  }
  for (const key of CORE_THEME_TOKENS) {
    if (out[key] === undefined) {
      const value = style.getPropertyValue(key).trim();
      if (value) out[key] = value;
    }
  }
  return out;
}

/**
 * Creates a permission-checked `PluginContext` SDK and a disposer that removes every slot,
 * panel, and event subscription created by `record.id`.
 */
export function createPluginSdk(record: ExtensionRecord, host: PluginSdkHostCallbacks): { sdk: PluginContext; dispose: () => void } {
  ensurePluginHostBridge();
  const granted = new Set<ExtensionPermission>(record.permissions);
  const disposers = new Set<() => void>();
  let active = true;

  const requirePermission = (perm: ExtensionPermission, action: string): void => {
    if (!granted.has(perm)) {
      throw new Error(`Plugin "${record.id}" lacks permission "${perm}" for ${action}`);
    }
  };

  const track = (cleanup: () => void): (() => void) => {
    if (!active) {
      cleanup();
      return () => undefined;
    }
    let done = false;
    const wrapped = () => {
      if (done) return;
      done = true;
      disposers.delete(wrapped);
      cleanup();
    };
    disposers.add(wrapped);
    return wrapped;
  };

  const sdk: PluginContext = {
    pluginId: record.id,
    version: record.version,
    apiVersion: "octo.plugin/v1",
    react: React,
    slots: {
      register(slot, specOrRender, opts) {
        if (!active) return () => undefined;
        const slotName: string = slot;
        requirePermission("ui:slots", `slots.register("${slotName}")`);
        if (!isExtensionSlotName(slot)) {
          throw new Error(`Plugin "${record.id}" attempted to register unknown slot "${slotName}"`);
        }
        const spec: PluginSlotContributionConfig =
          typeof specOrRender === "function"
            ? {
                ...(opts?.id !== undefined ? { id: opts.id } : {}),
                ...(opts?.order !== undefined ? { order: opts.order } : {}),
                ...(opts?.priority !== undefined ? { priority: opts.priority } : {}),
                render: specOrRender,
              }
            : specOrRender;
        if (typeof spec.render !== "function") {
          throw new Error(`Plugin "${record.id}" slots.register("${slot}") requires a render function`);
        }
        return track(
          registerSlotContribution({
            pluginId: record.id,
            slot,
            ...(spec.id !== undefined ? { id: spec.id } : {}),
            ...(spec.order !== undefined ? { order: spec.order } : {}),
            ...(spec.priority !== undefined ? { priority: spec.priority } : {}),
            render: spec.render,
          }),
        );
      },
      registerPanel(panel) {
        if (!active) return () => undefined;
        requirePermission("ui:panel", `slots.registerPanel("${panel.id}")`);
        const id = panel.id.trim();
        const title = panel.title.trim();
        if (!id || !title) {
          throw new Error(`Plugin "${record.id}" registerPanel requires non-empty id and title`);
        }
        if (typeof panel.render !== "function") {
          throw new Error(`Plugin "${record.id}" registerPanel("${id}") requires a render function`);
        }
        return track(
          registerPluginPanel({
            pluginId: record.id,
            viewId: id,
            title,
            ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
            render: panel.render,
          }),
        );
      },
    },
    events: {
      subscribe(topicPattern, handler) {
        if (!active) return () => undefined;
        requirePermission("events:subscribe", `events.subscribe("${topicPattern}")`);
        if (!isValidTopicPattern(topicPattern)) {
          throw new Error(`Plugin "${record.id}" passed invalid topic pattern "${topicPattern}"`);
        }
        if (typeof handler !== "function") {
          throw new Error(`Plugin "${record.id}" events.subscribe requires a handler function`);
        }
        return track(host.registerEventSubscription(record.id, topicPattern, handler));
      },
      emit(eventName, payload, opts) {
        if (!active) return Promise.reject(new Error(`Plugin "${record.id}" is not active`));
        requirePermission("events:emit", `events.emit("${eventName}")`);
        const trimmed = eventName.trim();
        const prefix = `ext.${record.id}.`;
        const type = trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`;
        if (!isValidPluginTopic(record.id, type)) {
          throw new Error(`Plugin "${record.id}" passed invalid event topic "${eventName}"`);
        }
        return host.extensions.emitEvent(record.id, {
          type,
          ...(payload !== undefined ? { payload } : {}),
          ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
          ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
          ...(opts?.correlationId !== undefined ? { correlationId: opts.correlationId } : {}),
        });
      },
    },
    api: {
      callRpc<T = unknown>(method: string, params?: unknown) {
        if (!active) return Promise.reject(new Error(`Plugin "${record.id}" is not active`));
        requirePermission("rpc:handle", `api.callRpc("${method}")`);
        return host.extensions.callRpc<T>(record.id, method, params);
      },
      async getConfig() {
        if (!active) throw new Error(`Plugin "${record.id}" is not active`);
        requirePermission("config:read", "api.getConfig()");
        const res = await host.extensions.getConfig(record.id);
        return res.config;
      },
      setConfig(config) {
        if (!active) return Promise.reject(new Error(`Plugin "${record.id}" is not active`));
        requirePermission("config:write", "api.setConfig()");
        return host.extensions.setConfig(record.id, config);
      },
    },
    ui: {
      toast(messageOrArgs, opts) {
        if (!active) return "";
        requirePermission("ui:toast", "ui.toast()");
        const args: PluginToastArgs =
          typeof messageOrArgs === "string"
            ? {
                message: messageOrArgs,
                ...(opts?.title !== undefined ? { title: opts.title } : {}),
                ...(opts?.tone !== undefined ? { tone: opts.tone } : {}),
                ...(opts?.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
              }
            : messageOrArgs;
        return pushToast({
          ...(args.title !== undefined ? { title: args.title } : {}),
          message: args.message,
          ...(args.tone !== undefined ? { tone: args.tone } : {}),
          ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        });
      },
      openPanel(panelId) {
        if (!active) return;
        requirePermission("ui:panel", `ui.openPanel("${panelId}")`);
        host.onOpenPanel?.(record.id, panelId);
      },
      closePanel(panelId) {
        if (!active) return;
        requirePermission("ui:panel", `ui.closePanel("${panelId}")`);
        host.onClosePanel?.(record.id, panelId);
      },
    },
    workspace: {
      getSnapshot: host.getWorkspaceSnapshot,
      subscribe(cb) {
        if (!active) return () => undefined;
        return track(host.subscribeWorkspace(cb));
      },
    },
    theme: {
      tokens: readThemeTokens,
    },
  };

  const dispose = () => {
    if (!active) return;
    active = false;
    const pending = [...disposers].reverse();
    disposers.clear();
    for (const cleanup of pending) {
      try {
        cleanup();
      } catch {
        // Isolate disposer errors so remaining registrations still clean up.
      }
    }
  };

  return { sdk, dispose };
}

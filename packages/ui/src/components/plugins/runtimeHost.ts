import { BridgeError, type ExtensionRecord, type ExtensionsApi, type PluginEventEnvelope } from "@octo/agent-client";
import { errorMessage } from "../../lib/format";
import { clearPluginFrontendError, publishPluginBusEvent, publishPluginBusReconnect, setPluginFrontendError } from "../../state/pluginRuntimeBus";
import { markPluginTabsSynced } from "../../state/pluginTabs";
import { pushToast } from "../../state/toasts";
import { matchTopicPattern, type PluginWorkspaceSnapshot } from "./hostSdk";
import { createPluginLoader, type PluginLoader, type PluginLoaderOptions } from "./loader";

type EventSubscriber = {
  readonly pluginId: string;
  readonly pattern: string;
  readonly handler: (event: PluginEventEnvelope) => void;
};

export type PluginRuntimeHostOptions = {
  extensions: ExtensionsApi;
  getWorkspaceSnapshot: () => PluginWorkspaceSnapshot;
  subscribeWorkspace: (cb: (snapshot: PluginWorkspaceSnapshot) => void) => () => void;
  onOpenPanel?: ((pluginId: string, panelId: string) => void) | undefined;
  onClosePanel?: ((pluginId: string, panelId: string) => void) | undefined;
  onClosePluginTabs?: ((pluginId: string) => void) | undefined;
  loaderOverrides?: Pick<PluginLoaderOptions, "importModule" | "createBlobUrl" | "revokeBlobUrl" | "injectStyle"> | undefined;
};

export type PluginRuntimeHostController = {
  isLoaded(pluginId: string): boolean;
  applyRecord(record: ExtensionRecord): void;
  unload(pluginId: string): void;
  sync(): Promise<void>;
  dispose(): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractPluginId(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.id === "string" && payload.id) return payload.id;
  if (typeof payload.pluginId === "string" && payload.pluginId) return payload.pluginId;
  if (isRecord(payload.extension) && typeof payload.extension.id === "string" && payload.extension.id) {
    return payload.extension.id;
  }
  return null;
}

function extractExtensionRecord(payload: unknown): ExtensionRecord | null {
  if (!isRecord(payload)) return null;
  const candidate = isRecord(payload.extension) ? payload.extension : null;
  if (
    candidate &&
    typeof candidate.id === "string" &&
    typeof candidate.version === "string" &&
    typeof candidate.status === "string" &&
    isRecord(candidate.manifest)
  ) {
    return candidate as ExtensionRecord;
  }
  return null;
}

function extractPluginHook(payload: unknown): string | null {
  if (!isRecord(payload) || typeof payload.hook !== "string") return null;
  const hook = payload.hook.trim();
  return hook !== "" ? hook : null;
}

function extractPluginErrorText(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  if (typeof payload.error === "string" && payload.error.trim() !== "") return payload.error.trim();
  if (typeof payload.message === "string" && payload.message.trim() !== "") return payload.message.trim();
  return null;
}

/**
 * Coordinates runtime extension loading, event-bus dispatch, and lifecycle teardown for `PluginRuntimeHost`.
 * Transient fail-open middleware warnings (`plugin.error` with a `hook` while status stays `"active"`)
 * surface a warning toast without unloading the plugin frontend or closing its open dock tabs.
 */
export function createPluginRuntimeHost(options: PluginRuntimeHostOptions): PluginRuntimeHostController {
  const { extensions, getWorkspaceSnapshot, subscribeWorkspace, onOpenPanel, onClosePanel, onClosePluginTabs, loaderOverrides } = options;

  const state = { alive: true };
  let syncSeq = 0;
  let hasOpened = false;
  let needsSyncOnOpen = false;
  const eventSubs = new Set<EventSubscriber>();
  const pluginGen = new Map<string, number>();

  const getGen = (pluginId: string): number => pluginGen.get(pluginId) ?? 0;
  const bumpGen = (pluginId: string): number => {
    const next = getGen(pluginId) + 1;
    pluginGen.set(pluginId, next);
    return next;
  };

  const loader: PluginLoader = createPluginLoader({
    extensions,
    hostCallbacks: {
      registerEventSubscription: (pluginId, pattern, handler) => {
        const entry: EventSubscriber = { pluginId, pattern, handler };
        eventSubs.add(entry);
        return () => {
          eventSubs.delete(entry);
        };
      },
      getWorkspaceSnapshot,
      subscribeWorkspace,
      ...(onOpenPanel !== undefined ? { onOpenPanel } : {}),
      ...(onClosePanel !== undefined ? { onClosePanel } : {}),
    },
    ...(loaderOverrides?.importModule !== undefined ? { importModule: loaderOverrides.importModule } : {}),
    ...(loaderOverrides?.createBlobUrl !== undefined ? { createBlobUrl: loaderOverrides.createBlobUrl } : {}),
    ...(loaderOverrides?.revokeBlobUrl !== undefined ? { revokeBlobUrl: loaderOverrides.revokeBlobUrl } : {}),
    ...(loaderOverrides?.injectStyle !== undefined ? { injectStyle: loaderOverrides.injectStyle } : {}),
    onError: (pluginId, err) => {
      const msg = errorMessage(err);
      setPluginFrontendError(pluginId, msg);
      void extensions.reportError?.(pluginId, { error: msg, validationErrors: [msg] }).catch(() => {
        // Frontend error is already recorded locally in pluginRuntimeBus and shown in Settings -> Plugins.
      });
      pushToast({
        title: `Plugin error (${pluginId})`,
        message: msg,
        tone: "err",
      });
    },
  });

  const unloadAndClose = (pluginId: string): void => {
    clearPluginFrontendError(pluginId);
    loader.unloadPlugin(pluginId);
    onClosePluginTabs?.(pluginId);
  };

  const loadWithClear = async (record: ExtensionRecord): Promise<boolean> => {
    clearPluginFrontendError(record.id);
    return loader.loadPlugin(record);
  };

  const pushHookWarning = (pluginId: string, hook: string, detail: string | null): void => {
    pushToast({
      title: `Plugin warning (${pluginId})`,
      message: detail ? `Hook "${hook}" failed: ${detail}` : `Middleware hook "${hook}" failed; plugin remains active.`,
      tone: "warn",
    });
  };

  const pushFatalError = (pluginId: string, hook: string | null, detail: string | null): void => {
    const message = detail ? (hook ? `Hook "${hook}" failed: ${detail}` : detail) : "Plugin stopped due to an error.";
    pushToast({
      title: `Plugin error (${pluginId})`,
      message,
      tone: "err",
    });
  };

  const loadAll = async (): Promise<void> => {
    if (!state.alive) return;
    const seq = ++syncSeq;
    const startGen = new Map(pluginGen);
    try {
      const list = await extensions.list();
      if (!state.alive || seq !== syncSeq) return;
      needsSyncOnOpen = false;
      const shouldSkip = (id: string): boolean => getGen(id) !== (startGen.get(id) ?? 0);
      for (const rec of list) {
        if (!shouldSkip(rec.id) && rec.status === "active" && !loader.isLoaded(rec.id)) {
          clearPluginFrontendError(rec.id);
        }
      }
      await loader.syncPlugins(list, shouldSkip, (prunedId) => {
        clearPluginFrontendError(prunedId);
        onClosePluginTabs?.(prunedId);
      });
      if (state.alive && seq === syncSeq) markPluginTabsSynced(true);
    } catch {
      if (state.alive && seq === syncSeq) needsSyncOnOpen = true;
      // Health polling and event stream handle bridge disconnects.
    }
  };

  void loadAll();

  const applyRecord = (record: ExtensionRecord): void => {
    if (!state.alive) return;
    bumpGen(record.id);
    if (record.status === "active" && record.manifest.frontend?.entry) {
      void loadWithClear(record);
      return;
    }
    unloadAndClose(record.id);
  };

  const unload = (pluginId: string): void => {
    if (!state.alive) return;
    bumpGen(pluginId);
    unloadAndClose(pluginId);
  };

  const unsubEvents = extensions.subscribeEvents(
    (env) => {
      if (!state.alive) return;

      if (env.type.startsWith("plugin.") || env.type === "modes.updated" || env.type === "harness.tool.blocked") {
        publishPluginBusEvent(env);
      }

      for (const sub of [...eventSubs]) {
        if (!matchTopicPattern(sub.pattern, env.type)) continue;
        try {
          sub.handler(env);
        } catch {
          // Isolate event handler throws from other plugins and host lifecycle.
        }
      }

      if (env.type === "plugin.activated" || env.type === "plugin.installed") {
        const embedded = extractExtensionRecord(env.payload);
        if (embedded) {
          bumpGen(embedded.id);
          if (embedded.status === "active") void loadWithClear(embedded);
          return;
        }
        const id = extractPluginId(env.payload);
        if (!id) return;
        const gen = bumpGen(id);
        void extensions
          .get(id)
          .then((rec) => {
            if (state.alive && getGen(id) === gen && rec.status === "active") return loader.loadPlugin(rec);
            return false;
          })
          .catch((err: unknown) => {
            if (state.alive && getGen(id) === gen) {
              pushToast({
                title: `Plugin error (${id})`,
                message: errorMessage(err),
                tone: "err",
              });
            }
            return false;
          });
        return;
      }

      if (env.type === "plugin.deactivated" || env.type === "plugin.uninstalled") {
        const id = extractPluginId(env.payload);
        if (!id) return;
        bumpGen(id);
        unloadAndClose(id);
        return;
      }

      if (env.type === "plugin.error") {
        const id = extractPluginId(env.payload);
        if (!id) return;
        const hook = extractPluginHook(env.payload);
        const detail = extractPluginErrorText(env.payload);
        const embedded = extractExtensionRecord(env.payload);

        if (!hook) {
          bumpGen(id);
          unloadAndClose(id);
          pushFatalError(id, null, detail);
          return;
        }

        if (embedded) {
          if (embedded.status !== "active") {
            bumpGen(id);
            unloadAndClose(id);
            pushFatalError(id, hook, detail ?? embedded.lastError ?? null);
          } else {
            pushHookWarning(id, hook, detail);
          }
          return;
        }

        const gen = getGen(id);
        void extensions
          .get(id)
          .then((rec) => {
            if (!state.alive || getGen(id) !== gen) return;
            if (rec.status !== "active") {
              bumpGen(id);
              unloadAndClose(id);
              pushFatalError(id, hook, detail ?? rec.lastError ?? null);
              return;
            }
            pushHookWarning(id, hook, detail);
          })
          .catch((err: unknown) => {
            if (!state.alive || getGen(id) !== gen) return;
            if (err instanceof BridgeError && err.status === 404) {
              bumpGen(id);
              unloadAndClose(id);
              return;
            }
            pushHookWarning(id, hook, detail);
          });
      }
    },
    () => {
      if (state.alive) needsSyncOnOpen = true;
    },
    () => {
      if (!state.alive) return;
      if (hasOpened || needsSyncOnOpen) {
        needsSyncOnOpen = false;
        void loadAll();
        publishPluginBusReconnect();
      }
      hasOpened = true;
    },
  );

  return {
    isLoaded: (pluginId) => loader.isLoaded(pluginId),
    applyRecord,
    unload,
    sync: loadAll,
    dispose: () => {
      state.alive = false;
      unsubEvents();
      loader.disposeAll();
      markPluginTabsSynced(false);
      eventSubs.clear();
      pluginGen.clear();
    },
  };
}

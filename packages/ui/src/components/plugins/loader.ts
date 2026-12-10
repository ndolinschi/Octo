import type { ExtensionRecord, ExtensionsApi } from "@octo/agent-client";
import { errorMessage } from "../../lib/format";
import { unregisterPluginSlots } from "../../state/pluginSlots";
import { unregisterPluginPanels, setPluginPanelLoading } from "../../state/pluginTabs";
import { createPluginSdk, ensurePluginHostBridge, type PluginContext, type PluginSdkHostCallbacks } from "./hostSdk";

type ActivateFn = (sdk: PluginContext) => unknown;
type DeactivateFn = () => unknown;

type PluginModuleShape = {
  activate?: ActivateFn;
  deactivate?: DeactivateFn;
  default?: {
    activate?: ActivateFn;
    deactivate?: DeactivateFn;
  };
};

export type PluginLoaderOptions = {
  extensions: ExtensionsApi;
  hostCallbacks: Omit<PluginSdkHostCallbacks, "extensions">;
  importModule?: ((url: string) => Promise<unknown>) | undefined;
  createBlobUrl?: ((code: string) => string) | undefined;
  revokeBlobUrl?: ((url: string) => void) | undefined;
  injectStyle?: ((pluginId: string, path: string, css: string) => () => void) | undefined;
  onError?: ((pluginId: string, error: Error) => void) | undefined;
};

type ActivePlugin = {
  readonly version: string;
  readonly updatedAt: string;
  readonly dispose: () => void;
};

export type PluginLoader = {
  loadPlugin(record: ExtensionRecord): Promise<boolean>;
  unloadPlugin(pluginId: string): void;
  syncPlugins(records: readonly ExtensionRecord[], shouldSkip?: (pluginId: string) => boolean, onPruned?: (pluginId: string) => void): Promise<void>;
  disposeAll(): void;
  isLoaded(pluginId: string): boolean;
};

function defaultImportModule(url: string): Promise<unknown> {
  return import(/* @vite-ignore */ url);
}

function defaultCreateBlobUrl(code: string): string {
  const blob = new Blob([code], { type: "text/javascript" });
  return URL.createObjectURL(blob);
}

function defaultRevokeBlobUrl(url: string): void {
  URL.revokeObjectURL(url);
}

function defaultInjectStyle(pluginId: string, path: string, css: string): () => void {
  if (typeof document === "undefined") return () => undefined;
  const style = document.createElement("style");
  style.dataset.octoPlugin = pluginId;
  style.dataset.octoStyle = path;
  style.textContent = css;
  document.head.appendChild(style);
  return () => {
    style.remove();
  };
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(errorMessage(err));
}

function resolveLifecycle(mod: unknown): { activate?: ActivateFn; deactivate?: DeactivateFn } {
  if (!mod || typeof mod !== "object") return {};
  const m = mod as PluginModuleShape;
  const activate = typeof m.activate === "function" ? m.activate : typeof m.default?.activate === "function" ? m.default.activate : undefined;
  const deactivate = typeof m.deactivate === "function" ? m.deactivate : typeof m.default?.deactivate === "function" ? m.default.deactivate : undefined;
  return {
    ...(activate ? { activate } : {}),
    ...(deactivate ? { deactivate } : {}),
  };
}

function resolveDisposer(value: unknown): (() => unknown) | undefined {
  if (typeof value === "function") return value as () => unknown;
  if (typeof value === "object" && value !== null && "dispose" in value && typeof (value as { dispose?: unknown }).dispose === "function") {
    const obj = value as { dispose(): unknown };
    return () => obj.dispose();
  }
  return undefined;
}

function safeCall(fn: (() => unknown) | undefined): void {
  if (!fn) return;
  try {
    const out = fn();
    if (out && typeof (out as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(out).catch(() => undefined);
    }
  } catch {
    // Disposer failure must not block unloading other plugins or host cleanup.
  }
}

/**
 * Loads active extension frontends via authenticated `fetchAssetText`, injects scoped `<style>`
 * tags, imports single-file ESM modules through revoked `Blob` URLs, and cleans up on unload.
 */
export function createPluginLoader(options: PluginLoaderOptions): PluginLoader {
  const {
    extensions,
    hostCallbacks,
    importModule = defaultImportModule,
    createBlobUrl = defaultCreateBlobUrl,
    revokeBlobUrl = defaultRevokeBlobUrl,
    injectStyle = defaultInjectStyle,
    onError,
  } = options;

  const active = new Map<string, ActivePlugin>();
  const inFlightSdk = new Map<string, () => void>();
  const tokens = new Map<string, number>();
  let nextToken = 0;

  const bumpToken = (pluginId: string): number => {
    const token = ++nextToken;
    tokens.set(pluginId, token);
    return token;
  };

  const isCurrentToken = (pluginId: string, token: number): boolean => tokens.get(pluginId) === token;

  const unloadPluginInternal = (pluginId: string, clearLoading: boolean): void => {
    bumpToken(pluginId);
    const pendingSdk = inFlightSdk.get(pluginId);
    if (pendingSdk) {
      inFlightSdk.delete(pluginId);
      safeCall(pendingSdk);
    }
    const existing = active.get(pluginId);
    if (existing) {
      active.delete(pluginId);
      existing.dispose();
    }
    unregisterPluginSlots(pluginId);
    unregisterPluginPanels(pluginId);
    if (clearLoading) {
      setPluginPanelLoading(pluginId, false);
    }
  };

  const unloadPlugin = (pluginId: string): void => {
    unloadPluginInternal(pluginId, true);
  };

  const loadPlugin = async (record: ExtensionRecord): Promise<boolean> => {
    const frontend = record.manifest.frontend;
    if (record.status !== "active" || !frontend?.entry) {
      unloadPlugin(record.id);
      return false;
    }

    const existing = active.get(record.id);
    if (existing?.version === record.version && existing.updatedAt === record.updatedAt) {
      return true;
    }

    setPluginPanelLoading(record.id, true);
    unloadPluginInternal(record.id, false);
    const token = bumpToken(record.id);
    ensurePluginHostBridge();

    const styleCleanups: (() => void)[] = [];
    let disposeSdk: (() => void) | null = null;

    const cleanupPartial = () => {
      for (const removeStyle of styleCleanups.splice(0)) safeCall(removeStyle);
      safeCall(disposeSdk ?? undefined);
      disposeSdk = null;
    };

    try {
      const stylePaths = frontend.styles ?? [];
      const [jsCode, cssList] = await Promise.all([
        extensions.fetchAssetText(record.id, frontend.entry),
        Promise.all(stylePaths.map((p) => extensions.fetchAssetText(record.id, p).then((css) => ({ path: p, css })))),
      ]);

      if (!isCurrentToken(record.id, token)) {
        return false;
      }

      for (const { path, css } of cssList) {
        styleCleanups.push(injectStyle(record.id, path, css));
      }

      const blobUrl = createBlobUrl(jsCode);
      let mod: unknown;
      try {
        mod = await importModule(blobUrl);
      } finally {
        revokeBlobUrl(blobUrl);
      }

      const { activate, deactivate } = resolveLifecycle(mod);
      if (!isCurrentToken(record.id, token)) {
        cleanupPartial();
        return false;
      }

      if (!activate) {
        throw new Error(`Plugin "${record.id}" entry "${frontend.entry}" does not export activate(sdk)`);
      }

      const built = createPluginSdk(record, { ...hostCallbacks, extensions });
      disposeSdk = built.dispose;
      inFlightSdk.set(record.id, built.dispose);

      let maybeDisposer: unknown;
      try {
        maybeDisposer = await activate(built.sdk);
      } finally {
        if (inFlightSdk.get(record.id) === built.dispose) {
          inFlightSdk.delete(record.id);
        }
      }
      const userDisposer = resolveDisposer(maybeDisposer);

      if (!isCurrentToken(record.id, token)) {
        safeCall(userDisposer);
        safeCall(deactivate);
        cleanupPartial();
        return false;
      }

      let disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        safeCall(userDisposer);
        safeCall(deactivate);
        cleanupPartial();
      };

      active.set(record.id, {
        version: record.version,
        updatedAt: record.updatedAt,
        dispose,
      });
      return true;
    } catch (err) {
      if (disposeSdk && inFlightSdk.get(record.id) === disposeSdk) {
        inFlightSdk.delete(record.id);
      }
      cleanupPartial();
      if (isCurrentToken(record.id, token)) {
        unregisterPluginSlots(record.id);
        unregisterPluginPanels(record.id);
        onError?.(record.id, toError(err));
      }
      return false;
    } finally {
      if (isCurrentToken(record.id, token)) {
        setPluginPanelLoading(record.id, false);
      }
    }
  };

  const syncPlugins = async (
    records: readonly ExtensionRecord[],
    shouldSkip?: (pluginId: string) => boolean,
    onPruned?: (pluginId: string) => void,
  ): Promise<void> => {
    const activeIds = new Set<string>();
    const toLoad: ExtensionRecord[] = [];
    for (const rec of records) {
      if (shouldSkip?.(rec.id)) continue;
      if (rec.status === "active" && rec.manifest.frontend?.entry) {
        activeIds.add(rec.id);
        toLoad.push(rec);
      }
    }
    for (const id of [...active.keys()]) {
      if (!activeIds.has(id) && !shouldSkip?.(id)) {
        unloadPlugin(id);
        onPruned?.(id);
      }
    }
    await Promise.all(toLoad.map((rec) => loadPlugin(rec)));
  };

  const disposeAll = (): void => {
    for (const id of [...new Set([...active.keys(), ...inFlightSdk.keys(), ...tokens.keys()])]) {
      unloadPlugin(id);
    }
  };

  return {
    loadPlugin,
    unloadPlugin,
    syncPlugins,
    disposeAll,
    isLoaded: (pluginId) => active.has(pluginId),
  };
}

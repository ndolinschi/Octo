import type { ExtensionRecord, PluginEventEnvelope } from "@octo/agent-client";
import { useCallback, useSyncExternalStore } from "react";

export type PluginRuntimeBridge = {
  applyRecord(record: ExtensionRecord): void;
  unload(pluginId: string): void;
  sync(): Promise<void>;
};

let activeBridge: PluginRuntimeBridge | null = null;
const eventListeners = new Set<(event: PluginEventEnvelope) => void>();
const reconnectListeners = new Set<() => void>();
const frontendErrors = new Map<string, string>();
const frontendErrorListeners = new Set<() => void>();

function notifyFrontendErrors(): void {
  for (const listener of [...frontendErrorListeners]) {
    try {
      listener();
    } catch {
      // Isolate individual subscribers from runtime error updates.
    }
  }
}

/** Records a frontend `activate(sdk)` or permission error so Settings -> Plugins never shows the plugin as active. */
export function setPluginFrontendError(pluginId: string, message: string): void {
  if (frontendErrors.get(pluginId) === message) return;
  frontendErrors.set(pluginId, message);
  notifyFrontendErrors();
}

/** Clears a recorded frontend activation error when a plugin reloads cleanly or unloads. */
export function clearPluginFrontendError(pluginId: string): void {
  if (!frontendErrors.delete(pluginId)) return;
  notifyFrontendErrors();
}

export function getPluginFrontendError(pluginId: string): string | null {
  return frontendErrors.get(pluginId) ?? null;
}

export function subscribePluginFrontendErrors(listener: () => void): () => void {
  frontendErrorListeners.add(listener);
  return () => {
    frontendErrorListeners.delete(listener);
  };
}

export function usePluginFrontendError(pluginId: string): string | null {
  const getSnapshot = useCallback(() => getPluginFrontendError(pluginId), [pluginId]);
  return useSyncExternalStore(subscribePluginFrontendErrors, getSnapshot, getSnapshot);
}

/**
 * Registers the active `PluginRuntimeHost` lifecycle bridge so Settings actions in the same
 * window update loaded plugin slots, styles, and dock panels immediately without waiting for SSE.
 */
export function registerPluginRuntimeBridge(bridge: PluginRuntimeBridge): () => void {
  activeBridge = bridge;
  return () => {
    if (activeBridge === bridge) {
      activeBridge = null;
    }
  };
}

export function hasPluginRuntimeBridge(): boolean {
  return activeBridge !== null;
}

export function notifyPluginRecord(record: ExtensionRecord): void {
  activeBridge?.applyRecord(record);
}

export function notifyPluginUnloaded(pluginId: string): void {
  activeBridge?.unload(pluginId);
}

export function publishPluginBusEvent(event: PluginEventEnvelope): void {
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch {
      // Isolate individual Settings/listener errors from the runtime event pump.
    }
  }
}

export function subscribePluginBusEvents(listener: (event: PluginEventEnvelope) => void): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

export function publishPluginBusReconnect(): void {
  for (const listener of [...reconnectListeners]) {
    try {
      listener();
    } catch {
      // Isolate individual reconnect listener errors.
    }
  }
}

export function subscribePluginBusReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => {
    reconnectListeners.delete(listener);
  };
}

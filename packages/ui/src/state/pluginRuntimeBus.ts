import type { ExtensionRecord, PluginEventEnvelope } from "@octo/agent-client";

export type PluginRuntimeBridge = {
  applyRecord(record: ExtensionRecord): void;
  unload(pluginId: string): void;
  sync(): Promise<void>;
};

let activeBridge: PluginRuntimeBridge | null = null;
const eventListeners = new Set<(event: PluginEventEnvelope) => void>();
const reconnectListeners = new Set<() => void>();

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

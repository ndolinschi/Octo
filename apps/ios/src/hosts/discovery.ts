import { invokeVoid, isTauri, listenNative } from "../native/ipc";
import type { DiscoveredHost } from "./types";

function parseDiscovered(payload: unknown, onHosts: (hosts: DiscoveredHost[]) => void) {
  if (typeof payload !== "object" || payload === null) return;
  const hostsJson = (payload as { hostsJson?: unknown }).hostsJson;
  if (typeof hostsJson !== "string" || !hostsJson) return;
  try {
    const parsed = JSON.parse(hostsJson) as DiscoveredHost[];
    if (Array.isArray(parsed)) onHosts(parsed);
  } catch {
    // Ignore malformed discovery frame.
  }
}

export async function subscribeLanDiscovery(onHosts: (hosts: DiscoveredHost[]) => void): Promise<() => void> {
  if (!isTauri()) {
    onHosts([]);
    return () => {};
  }

  let unlistenPlugin: () => void;
  try {
    const { addPluginListener } = await import("@tauri-apps/api/core");
    const listener = await addPluginListener("octo-ios-native", "octo-lan-hosts", (payload) => {
      parseDiscovered(payload, onHosts);
    });
    unlistenPlugin = () => {
      void listener.unregister().catch(() => {});
    };
  } catch {
    // Fallback to global event listener if mobile plugin listener API is absent.
    unlistenPlugin = await listenNative("octo-lan-hosts", (payload) => {
      parseDiscovered(payload, onHosts);
    });
  }

  try {
    await invokeVoid("octo_start_discovery");
  } catch {
    // Non-iOS desktop preview build or Local Network permission declined.
  }

  return () => {
    unlistenPlugin();
    void invokeVoid("octo_stop_discovery").catch(() => {});
  };
}

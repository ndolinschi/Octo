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

export async function refreshLanDiscovery(): Promise<void> {
  if (!isTauri()) return;
  try {
    await invokeVoid("octo_start_discovery");
  } catch {
    // Non-iOS desktop preview build or Local Network permission declined.
  }
}

export async function subscribeLanDiscovery(onHosts: (hosts: DiscoveredHost[]) => void): Promise<() => void> {
  if (!isTauri()) {
    onHosts([]);
    return () => {};
  }

  const unlisten = await listenNative("octo-lan-hosts", (payload) => {
    parseDiscovered(payload, onHosts);
  });

  await refreshLanDiscovery();

  return () => {
    unlisten();
    void invokeVoid("octo_stop_discovery").catch(() => {});
  };
}

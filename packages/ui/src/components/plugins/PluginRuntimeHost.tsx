import { useEffect, useRef, useSyncExternalStore } from "react";
import { useLatest } from "../../lib/hooks";
import { useApp, type Health } from "../../state/app";
import { useHost } from "../../state/host";
import { useNav } from "../../state/nav";
import { registerPluginRuntimeBridge } from "../../state/pluginRuntimeBus";
import { pushToast } from "../../state/toasts";
import type { PluginWorkspaceSnapshot } from "./hostSdk";
import { createPluginRuntimeHost, type PluginRuntimeHostController, type PluginRuntimeHostOptions } from "./runtimeHost";

export type PluginRuntimeHostProps = {
  projectId: string | null;
  sessionId: string | null;
  theme: string;
  health: Health;
  loaderOverrides?: PluginRuntimeHostOptions["loaderOverrides"] | undefined;
};

/**
 * Lazy-mounted runtime host that activates installed `.zip` plugin frontends, dispatches
 * event bus updates over `/v1/extensions/events`, and tears down cleanly on disable/unmount.
 */
export function PluginRuntimeHost({ projectId, sessionId, theme, health, loaderOverrides }: PluginRuntimeHostProps) {
  const { bridge } = useApp();
  const host = useHost();
  const nav = useNav();
  const loaderOverridesRef = useLatest(loaderOverrides);

  const mountedWorkspace = useSyncExternalStore(nav.onWorkspaceSnapshot, nav.workspaceSnapshot, nav.workspaceSnapshot);
  const resolvedProjectId = mountedWorkspace ? mountedWorkspace.projectId : projectId;
  const resolvedSessionId = mountedWorkspace ? mountedWorkspace.sessionId : sessionId;

  const snapshotRef = useRef<PluginWorkspaceSnapshot>({
    projectId: resolvedProjectId,
    sessionId: resolvedSessionId,
    theme,
    health,
  });
  const workspaceListenersRef = useRef(new Set<(snap: PluginWorkspaceSnapshot) => void>());
  const runtimeRef = useRef<PluginRuntimeHostController | null>(null);
  const bridgeCleanupRef = useRef<(() => void) | null>(null);
  const prevHealthRef = useRef<Health>(health);

  useEffect(() => {
    const prev = snapshotRef.current;
    if (prev.projectId === resolvedProjectId && prev.sessionId === resolvedSessionId && prev.theme === theme && prev.health === health) {
      return;
    }
    const next: PluginWorkspaceSnapshot = {
      projectId: resolvedProjectId,
      sessionId: resolvedSessionId,
      theme,
      health,
    };
    snapshotRef.current = next;
    for (const cb of [...workspaceListenersRef.current]) {
      try {
        cb(next);
      } catch {
        // Ignore individual subscriber failures.
      }
    }
  }, [resolvedProjectId, resolvedSessionId, theme, health]);

  useEffect(() => {
    const extensions = bridge.extensions;
    if (!extensions || host.remoteDevice) {
      return;
    }

    if (health !== "online") {
      if (runtimeRef.current) {
        bridgeCleanupRef.current?.();
        bridgeCleanupRef.current = null;
        runtimeRef.current.dispose();
        runtimeRef.current = null;
      }
      prevHealthRef.current = health;
      return;
    }

    if (!runtimeRef.current) {
      prevHealthRef.current = health;
      const runtime = createPluginRuntimeHost({
        extensions,
        getWorkspaceSnapshot: () => snapshotRef.current,
        subscribeWorkspace: (cb) => {
          workspaceListenersRef.current.add(cb);
          return () => {
            workspaceListenersRef.current.delete(cb);
          };
        },
        onOpenPanel: (pluginId, panelId) => {
          const ws = nav.workspace();
          if (ws?.openPlugin) {
            ws.openPlugin(pluginId, panelId);
            nav.closeSettings(false);
            return;
          }
          nav.requestPluginPanel({ pluginId, viewId: panelId });
          if (nav.closeSettings(true)) return;
          nav.takePendingPluginPanel();
          pushToast({
            title: "Plugin panel",
            message: "Open a project workspace to view this plugin panel.",
            tone: "info",
          });
        },
        onClosePanel: (pluginId, panelId) => {
          nav.workspace()?.closePluginTabs?.(pluginId, panelId);
        },
        onClosePluginTabs: (pluginId) => {
          nav.workspace()?.closePluginTabs?.(pluginId);
        },
        ...(loaderOverridesRef.current !== undefined ? { loaderOverrides: loaderOverridesRef.current } : {}),
      });
      runtimeRef.current = runtime;
      bridgeCleanupRef.current?.();
      bridgeCleanupRef.current = registerPluginRuntimeBridge({
        applyRecord: runtime.applyRecord,
        unload: runtime.unload,
        sync: runtime.sync,
      });
      return;
    }

    if (prevHealthRef.current !== "online") {
      prevHealthRef.current = health;
      void runtimeRef.current.sync();
    }
  }, [bridge.extensions, host.remoteDevice, health, nav, loaderOverridesRef]);

  useEffect(() => {
    return () => {
      bridgeCleanupRef.current?.();
      bridgeCleanupRef.current = null;
      runtimeRef.current?.dispose();
      runtimeRef.current = null;
    };
  }, [bridge.extensions, host.remoteDevice, nav]);

  return null;
}

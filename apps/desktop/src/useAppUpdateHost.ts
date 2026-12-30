import type { AppUpdateViewState, HostAppUpdate } from "@octo/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { appVersion, updaterEnabled } from "./appVersion";
import {
  checkForAppUpdate,
  describeUpdateError,
  downloadAndInstallUpdate,
  initialUpdateState,
  releasePageUrl,
  type AppUpdateState,
} from "./appUpdate";
import { isTauri } from "./bridgeChoice";

function toView(state: AppUpdateState): AppUpdateViewState {
  switch (state.phase) {
    case "idle":
      return { phase: "idle" };
    case "checking":
      return { phase: "checking" };
    case "available":
      return {
        phase: "available",
        version: state.update.version,
        notes: state.update.notes,
        currentVersion: state.update.currentVersion,
      };
    case "downloading": {
      const { total, downloaded } = state.progress;
      const percent = total && total > 0 ? (downloaded / total) * 100 : null;
      return {
        phase: "downloading",
        version: state.update.version,
        notes: state.update.notes,
        percent,
      };
    }
    case "installing":
      return { phase: "installing", version: state.update.version };
    case "error":
      return { phase: "error", message: state.message };
    default:
      return { phase: "idle" };
  }
}

export function useAppUpdateHost(opts?: { checkOnStartup?: boolean }): HostAppUpdate | undefined {
  const tauri = typeof window !== "undefined" && isTauri(window);
  const enabled = tauri && updaterEnabled();
  const [inner, setInner] = useState<AppUpdateState>(initialUpdateState);
  const startupRan = useRef(false);

  const check = useCallback(async () => {
    if (!tauri) return;
    setInner({ phase: "checking" });
    try {
      const update = await checkForAppUpdate();
      if (update) setInner({ phase: "available", update });
      else setInner({ phase: "idle" });
    } catch (e) {
      setInner({ phase: "error", message: describeUpdateError(e) });
    }
  }, [tauri]);

  const install = useCallback(async () => {
    setInner((s) => {
      if (s.phase !== "available") return s;
      const update = s.update;
      void (async () => {
        try {
          await downloadAndInstallUpdate((progress) => {
            setInner((cur) => {
              if (cur.phase !== "downloading") return cur;
              return { ...cur, progress };
            });
          });
          setInner({ phase: "installing", update });
        } catch (e) {
          setInner({ phase: "error", message: describeUpdateError(e) });
        }
      })();
      return { phase: "downloading", update, progress: { downloaded: 0, total: null } };
    });
  }, []);

  const openReleasePage = useCallback(async () => {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(releasePageUrl());
  }, []);

  const dismiss = useCallback(() => setInner({ phase: "idle" }), []);

  useEffect(() => {
    if (!opts?.checkOnStartup || !enabled || startupRan.current) return;
    startupRan.current = true;
    void check();
  }, [check, enabled, opts?.checkOnStartup]);

  return useMemo(() => {
    if (!tauri) return undefined;
    return {
      enabled,
      currentVersion: appVersion(),
      releasePageUrl: releasePageUrl(),
      state: toView(inner),
      check,
      install,
      openReleasePage,
      dismiss,
    };
  }, [tauri, enabled, inner, check, install, openReleasePage, dismiss]);
}
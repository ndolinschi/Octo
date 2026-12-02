import type { Setting, SettingsUpdate, SettingsView } from "@octo/agent-client";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { createRequiredContext } from "../../lib/context";
import { errorMessage } from "../../lib/format";
import { refreshProviders } from "../../lib/providers";
import { useApp } from "../../state/app";
import { useHost } from "../../state/host";

export type HarnessLoad = { status: "loading" } | { status: "unavailable" } | { status: "error"; message: string } | { status: "ready"; view: SettingsView };
const OFFLINE_LOAD: HarnessLoad = { status: "error", message: "Octo's local service is offline" };

type HarnessSettings = {
  load: HarnessLoad;
  get(id: string): Setting | undefined;
  /** Saved, but applies only after the harness (and the app's sidecars) restart. */
  needsRestart(id: string): boolean;
  /** Writes the update; the new view replaces the old one. Throws with the harness's message on refusal. */
  save(update: SettingsUpdate): Promise<void>;
  reload(): void;
};

const { Provider, useRequired } = createRequiredContext<HarnessSettings>("useHarnessSettings");
export const useHarnessSettings = useRequired;

/** The harness's settings (`harness.env`, `GET/PUT /v1/settings`), loaded once for the whole settings page. */
export function HarnessSettingsProvider({ children }: { children: ReactNode }) {
  const { bridge, health, refreshConfig, retry: appRetry } = useApp();
  // Remote access: the settings are local only (the tunnel refuses `/v1/settings`), so a paired device does not ask.
  const local = useHost().remoteDevice === undefined;
  const [load, setLoad] = useState<HarnessLoad>(() => (bridge.getSettings && local ? { status: "loading" } : { status: "unavailable" }));
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!bridge.getSettings || !local || health !== "online") return;
    let live = true;
    bridge.getSettings().then(
      (view) => live && setLoad({ status: "ready", view }),
      (e: unknown) => live && setLoad({ status: "error", message: errorMessage(e).replace(/\.$/, "") }),
    );
    return () => {
      live = false;
    };
  }, [bridge, local, health, attempt]);

  const save = useCallback(
    async (update: SettingsUpdate) => {
      if (!bridge.putSettings) throw new Error("This window can't change the settings of Octo's local service");
      const view = await bridge.putSettings(update);
      setLoad({ status: "ready", view });
      // Keys, the router switch and default models change what can run: the pickers re-read the providers.
      void refreshProviders(bridge);
      void refreshConfig();
    },
    [bridge, refreshConfig],
  );
  const reload = useCallback(() => {
    setLoad({ status: "loading" });
    if (health === "offline") appRetry();
    else setAttempt((n) => n + 1);
  }, [health, appRetry]);

  const value = useMemo<HarnessSettings>(() => {
    const effectiveLoad = load.status === "loading" && health === "offline" ? OFFLINE_LOAD : load;
    const view = effectiveLoad.status === "ready" ? effectiveLoad.view : null;
    const byId = view ? new Map(view.settings.map((s) => [s.id, s])) : null;
    const restartSet = view && view.restart_required.length > 0 ? new Set(view.restart_required) : null;
    return {
      load: effectiveLoad,
      get: (id) => byId?.get(id),
      needsRestart: (id) => restartSet?.has(id) ?? false,
      save,
      reload,
    };
  }, [load, health, save, reload]);
  return <Provider value={value}>{children}</Provider>;
}

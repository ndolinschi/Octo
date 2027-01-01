import { OctoApp } from "@octo/ui";
import { lazy, Suspense, useMemo } from "react";
import { bridgeLabel, isTauri, type BridgeChoice } from "./bridgeChoice";
import { pickFolder } from "./pickFolder";
import { useBridge } from "./useBridge";
import { useChromeDebug, useWindowChrome } from "./useWindowChrome";
import { macPreview } from "./windowChrome";
import { useAppUpdateHost } from "./useAppUpdateHost";

// Dev only: `?titlebar=mac` draws placeholder traffic lights (no production code or chunk).
const MacLightsPreview = import.meta.env.DEV ? lazy(() => import("./MacLightsPreview")) : null;
const LinuxWindowChrome = lazy(() => import("./LinuxWindowChrome"));

/** The shared UI on the chosen bridge (the browser path and the Tauri path both end here). */
export function BridgeShell({ choice, onRestart }: { choice: BridgeChoice; onRestart?: () => void }) {
  const bridge = useBridge(choice);
  const chrome = useWindowChrome();
  const guideY = useChromeDebug(chrome);
  const appUpdate = useAppUpdateHost({ checkOnStartup: true });
  const host = useMemo(() => {
    const h: {
      restart?: () => void;
      pickFolder?: () => Promise<string | null>;
      managesHarness?: boolean;
      appUpdate?: NonNullable<ReturnType<typeof useAppUpdateHost>>;
    } = {};
    // Only the Tauri path (HostedApp) passes `onRestart`: there the shell starts and restarts the harness.
    if (onRestart) {
      h.restart = onRestart;
      h.managesHarness = true;
    }
    if (isTauri(window)) h.pickFolder = () => pickFolder();
    if (appUpdate) h.appUpdate = appUpdate;
    return Object.keys(h).length ? h : undefined;
  }, [appUpdate, onRestart]);
  if (!bridge) return null;
  const app = (
    <OctoApp bridge={bridge} bridgeUrl={bridgeLabel(choice)} shell="desktop" demo={choice.kind === "demo"} chrome={chrome} {...(host ? { host } : {})} />
  );
  const Lights = import.meta.env.DEV && macPreview(window.location.search) === "mac" ? MacLightsPreview : null;
  const showLinuxChrome = chrome.overlay && chrome.insetEnd > 0;
  if (guideY === null && !Lights && !showLinuxChrome) return app;
  return (
    <>
      {app}
      {showLinuxChrome && (
        <Suspense fallback={null}>
          <LinuxWindowChrome />
        </Suspense>
      )}
      {Lights && (
        <Suspense fallback={null}>
          <Lights />
        </Suspense>
      )}
      {import.meta.env.DEV && guideY !== null && (
        <div aria-hidden data-chrome-guide className="pointer-events-none fixed inset-x-0 z-50 h-px bg-[#ff00ff]" style={{ top: guideY - 0.5 }} />
      )}
    </>
  );
}

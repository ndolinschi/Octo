import { lazy, Suspense, useLayoutEffect, useMemo } from "react";
import { initBenchProfiling } from "../lib/benchRenders";
import type { Bridge, ShellKind } from "@octo/agent-client";
import { HostProvider, type HostCapabilities } from "../state/host";
import { AppProvider } from "../state/app";
import { ChromeProvider, NO_CHROME, type WindowChrome } from "../state/chrome";
import { TabFlagsProvider, type TabFeatureOverrides } from "../state/tabFlags";
import { resolveTabFlags } from "../lib/tabFlags";
import { AppShell } from "./AppShell";
import { UpdatePromptBanner } from "../components/settings/UpdatePromptBanner";
import { useInputModality } from "../lib/modality";
import { useMediaQuery } from "../lib/hooks";
import { PHONE_QUERY, PhoneContext } from "../lib/phone";

// Demo-only gallery routes (`?demo=1#/__v7`, `?demo=1&gallery=1`); isolated in their own chunk so entry __vite__mapDeps stays small.
const DemoRoutes = lazy(() => import("./DemoRoutes").then((m) => ({ default: m.DemoRoutes })));
// The tooltip layer needs a hover first: its own chunk, fetched right after the first paint.
const Tooltips = lazy(() => import("../components/primitives/Tooltips").then((m) => ({ default: m.Tooltips })));

export type OctoAppProps = {
  bridge: Bridge;
  bridgeUrl: string;
  shell: ShellKind;
  demo?: boolean;
  host?: HostCapabilities;
  /** The window frame the shell draws (decision 54); omitted: a browser, no overlay and no insets. */
  chrome?: WindowChrome;
  /** UI-only tool-tab feature flag overrides (merged over `DEFAULT_TAB_FLAGS`, before `?tabs=`). */
  tabs?: TabFeatureOverrides;
};

export function OctoApp({ bridge, bridgeUrl, shell, demo = false, host, chrome = NO_CHROME, tabs }: OctoAppProps) {
  useInputModality();
  // Direction 7: the one phone switch; `data-phone` drives the `phone:` CSS variant.
  const query = useMediaQuery(PHONE_QUERY);
  const coarse = useMediaQuery("(pointer: coarse)");
  const phone = host?.layout ? host.layout === "phone" : query;
  const tabFlags = useMemo(() => resolveTabFlags(tabs, window.location.search), [tabs]);
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-phone", phone);
  }, [phone]);
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-ios", shell === "ios");
  }, [shell]);
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-touch", shell === "ios" || coarse);
  }, [shell, coarse]);
  useLayoutEffect(() => {
    initBenchProfiling(demo);
  }, [demo]);
  const demoV7 = demo && window.location.hash === "#/__v7";
  const demoGallery = demo && !demoV7 && new URLSearchParams(window.location.search).has("gallery");
  return (
    <PhoneContext.Provider value={phone}>
      <HostProvider value={host ?? {}}>
        <ChromeProvider value={chrome}>
          <TabFlagsProvider value={tabFlags}>
            <AppProvider bridge={bridge} bridgeUrl={bridgeUrl} shell={shell} demo={demo}>
              {demoV7 || demoGallery ? (
                <Suspense fallback={null}>
                  <DemoRoutes v7={demoV7} />
                </Suspense>
              ) : (
                <>
                  <UpdatePromptBanner />
                  <AppShell />
                </>
              )}
              <Suspense fallback={null}>
                <Tooltips />
              </Suspense>
            </AppProvider>
          </TabFlagsProvider>
        </ChromeProvider>
      </HostProvider>
    </PhoneContext.Provider>
  );
}

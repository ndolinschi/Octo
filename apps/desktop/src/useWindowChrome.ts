import type { WindowChrome } from "@octo/ui";
import { useEffect, useState } from "react";
import { isTauri } from "./bridgeChoice";
import {
  chromeFor,
  describeChrome,
  dragElement,
  isDragTarget,
  linuxPreview,
  macPreview,
  PREVIEW_LINUX_UA,
  PREVIEW_MAC_UA,
  type ChromeDebug,
} from "./windowChrome";

/**
 * The window frame for `OctoApp`'s `chrome` prop. In a browser it is the default (nothing loaded). In the macOS and Linux
 * apps it also maps the UI's `data-drag-region` areas to window dragging (press and drag; double-click zooms/maximizes) and
 * drops the macOS traffic-light inset in full screen. The Tauri window API is imported on demand.
 */
export function useWindowChrome(): WindowChrome {
  const tauri = isTauri(window);
  const [fullscreen, setFullscreen] = useState(false);
  const previewMac = import.meta.env.DEV ? macPreview(window.location.search) : null;
  const previewLinux = import.meta.env.DEV ? linuxPreview(window.location.search) : false;
  const chrome = previewMac
    ? chromeFor(true, PREVIEW_MAC_UA, previewMac === "mac-fullscreen")
    : previewLinux
      ? chromeFor(true, PREVIEW_LINUX_UA, false)
      : chromeFor(tauri, navigator.userAgent, fullscreen);
  const overlay = chrome.overlay;

  useEffect(() => {
    if (!overlay || !tauri) return;
    let live = true;
    let stop: (() => void) | null = null;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        if (!live) return;
        const win = getCurrentWindow();
        const onDown = (e: MouseEvent) => {
          if (e.button !== 0 || !isDragTarget(dragElement(e.target))) return;
          e.preventDefault();
          if (e.detail === 2) void win.toggleMaximize().catch(() => undefined);
          else if (e.detail === 1) void win.startDragging().catch(() => undefined);
        };
        document.addEventListener("mousedown", onDown);
        let unlisten: (() => void) | null = null;
        stop = () => {
          document.removeEventListener("mousedown", onDown);
          unlisten?.();
          unlisten = null;
        };
        const isLive = () => live;
        const sync = () =>
          void win
            .isFullscreen()
            .then((f) => isLive() && setFullscreen(f))
            .catch(() => undefined);
        try {
          const off = await win.onResized(sync);
          if (!isLive()) {
            off();
            return;
          }
          unlisten = off;
          sync();
        } catch {
          // Fullscreen inset tracking failed; keep window dragging active.
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
      stop?.();
    };
  }, [overlay, tauri]);

  return chrome;
}

/**
 * `OCTO_DEBUG_CHROME=1` (read by the shell's `chrome_debug` command): logs the configured and effective chrome values to the
 * console and returns the y of the guide line to draw (the row's control centre), else null.
 */
export function useChromeDebug(chrome: WindowChrome): number | null {
  const tauri = isTauri(window);
  const [debug, setDebug] = useState<ChromeDebug | null>(null);
  useEffect(() => {
    if (!tauri) return;
    let live = true;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<ChromeDebug>("chrome_debug"))
      .then((d) => live && d.enabled && setDebug(d))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [tauri]);
  useEffect(() => {
    if (debug) console.info(describeChrome(debug, chrome));
  }, [debug, chrome]);
  return debug ? (chrome.controlsCenterY ?? 20) : null;
}

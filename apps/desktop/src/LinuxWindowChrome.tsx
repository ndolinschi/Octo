import type { Window } from "@tauri-apps/api/window";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { isTauri } from "./bridgeChoice";

type ResizeDirection = Parameters<Window["startResizeDragging"]>[0];

const RESIZE_HANDLES: { dir: ResizeDirection; className: string }[] = [
  { dir: "North", className: "inset-x-2 top-0 h-1 cursor-n-resize" },
  { dir: "South", className: "inset-x-2 bottom-0 h-1 cursor-s-resize" },
  { dir: "West", className: "inset-y-2 left-0 w-1 cursor-w-resize" },
  { dir: "East", className: "inset-y-2 right-0 w-1 cursor-e-resize" },
  { dir: "NorthWest", className: "top-0 left-0 size-2 cursor-nw-resize" },
  { dir: "NorthEast", className: "top-0 right-0 size-2 cursor-ne-resize" },
  { dir: "SouthWest", className: "bottom-0 left-0 size-2 cursor-sw-resize" },
  { dir: "SouthEast", className: "bottom-0 right-0 size-2 cursor-se-resize" },
];

const CONTROL_BTN = "inline-flex size-ctl-sm shrink-0 items-center justify-center rounded-sm text-fg-3 transition-colors duration-fast";

/**
 * Integrated Linux window chrome (minimize, maximize/restore, close + borderless edge/corner resize handles).
 * Loaded lazily only when `chrome.overlay && chrome.insetEnd > 0`.
 */
export default function LinuxWindowChrome() {
  const tauri = isTauri(window);
  const winRef = useRef<Window | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    if (!tauri) return;
    let live = true;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        if (!live) return;
        const win = getCurrentWindow();
        winRef.current = win;
        const isLive = () => live;
        const sync = () => {
          void win
            .isMaximized()
            .then((m) => isLive() && setMaximized(m))
            .catch(() => undefined);
          void win
            .isFullscreen()
            .then((f) => isLive() && setFullscreen(f))
            .catch(() => undefined);
        };
        try {
          const off = await win.onResized(sync);
          if (!isLive()) {
            off();
            return;
          }
          unlisten = off;
          sync();
        } catch {
          // Keep window controls active even if resize tracking fails.
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
      winRef.current = null;
      unlisten?.();
      unlisten = null;
    };
  }, [tauri]);

  const onResizeDown = (dir: ResizeDirection) => (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    void winRef.current?.startResizeDragging(dir).catch(() => undefined);
  };

  return (
    <>
      <div data-window-controls data-no-drag className="fixed top-0 right-2 z-30 flex h-bar items-center gap-1">
        <span aria-hidden className="mr-1.5 h-3.5 w-px bg-line" />
        <button
          type="button"
          aria-label="Minimize window"
          title="Minimize"
          onClick={() => void winRef.current?.minimize().catch(() => undefined)}
          className={`${CONTROL_BTN} hover:bg-hover hover:text-fg`}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path d="M2.5 6h7" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          aria-label={maximized ? "Restore window" : "Maximize window"}
          title={maximized ? "Restore" : "Maximize"}
          onClick={() => void winRef.current?.toggleMaximize().catch(() => undefined)}
          className={`${CONTROL_BTN} hover:bg-hover hover:text-fg`}
        >
          {maximized ? (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
              <rect x="2.25" y="3.75" width="6" height="6" rx="1" stroke="currentColor" strokeWidth="1.25" />
              <path d="M4 3.75v-.5a1 1 0 0 1 1-1h3.75a1 1 0 0 1 1 1V7a1 1 0 0 1-1 1h-.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
              <rect x="2.5" y="2.5" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.25" />
            </svg>
          )}
        </button>
        <button
          type="button"
          aria-label="Close window"
          title="Close"
          onClick={() => void winRef.current?.close().catch(() => undefined)}
          className={`${CONTROL_BTN} hover:bg-err/15 hover:text-err`}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      {tauri && !maximized && !fullscreen && (
        <>
          <div aria-hidden className="pointer-events-none fixed inset-0 z-30 border border-line" />
          {RESIZE_HANDLES.map(({ dir, className }) => (
            <div key={dir} aria-hidden data-no-drag onMouseDown={onResizeDown(dir)} className={`fixed z-40 ${className}`} />
          ))}
        </>
      )}
    </>
  );
}

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { COPY_FEEDBACK_MS, LOADING_MIN_SHOWN_MS, LOADING_SHOW_AFTER_MS } from "./constants";
import { moveInList } from "./focus";

/* Hooks only lazily loaded views use (lists, loading states, copy feedback): kept out of `hooks.ts`, which the entry chunk carries whole. */

/** The clipboard API, which a page on plain http does not have (the DOM types say it always does). */
export const pageClipboard = () => (navigator as { clipboard?: Clipboard }).clipboard;

/**
 * Copies `text` with the clipboard API, or with the old `copy` command where the page has none (the web client over plain
 * http). Says so when neither works, and resolves to whether it did.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    const clipboard = pageClipboard();
    if (clipboard) {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused: try the command.
  }
  if (copyBySelection(text)) return true;
  window.alert("Couldn't copy to the clipboard. Select the text and copy it by hand.");
  return false;
}

function copyBySelection(text: string): boolean {
  const before = document.activeElement;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true; // no software keyboard
  area.style.cssText = "position:fixed;opacity:0";
  // Inside the open dialog, if any: its focus trap would take the selection away.
  (before?.closest('[role="dialog"]') ?? document.body).append(area);
  area.focus({ preventScroll: true });
  area.setSelectionRange(0, text.length);
  try {
    // Deprecated in the DOM types, and the only way on an http page.
    return (document as { execCommand(command: string): boolean }).execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    (before as HTMLElement | null)?.focus({ preventScroll: true });
  }
}

export function useCopy(timeoutMs = COPY_FEEDBACK_MS): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, []);
  const copy = useCallback(
    (text: string) => {
      void copyText(text).then((ok) => {
        if (!ok || !mounted.current) return;
        setCopied(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => {
          timer.current = null;
          setCopied(false);
        }, timeoutMs);
      });
    },
    [timeoutMs],
  );
  return [copied, copy];
}

/**
 * Whether to show a loading indicator for `loading`: never for loads under 200ms (no flash), and
 * once shown, for at least 300ms (no flicker). While it returns true, keep showing the indicator
 * even if the data has arrived.
 */
export function useDelayedLoading(loading: boolean): boolean {
  const [shown, setShown] = useState(false);
  const since = useRef(0);
  useEffect(() => {
    if (loading && !shown) {
      const id = window.setTimeout(() => {
        since.current = Date.now();
        setShown(true);
      }, LOADING_SHOW_AFTER_MS);
      return () => window.clearTimeout(id);
    }
    if (!loading && shown) {
      const id = window.setTimeout(() => setShown(false), Math.max(0, since.current + LOADING_MIN_SHOWN_MS - Date.now()));
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [loading, shown]);
  return shown;
}

/**
 * ↑/↓/Home/End between the `[data-row]` rows inside `ref` (lists of plain buttons: Home, Details). The container may mount
 * after the hook's first render (a list that appears once its data has loaded): every render checks whether `ref` points
 * at another element and rebinds.
 */
export function useRowKeys<T extends HTMLElement>(ref: RefObject<T | null>): void {
  const bound = useRef<T | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === bound.current) return;
    bound.current?.removeEventListener("keydown", moveInList);
    el?.addEventListener("keydown", moveInList);
    bound.current = el;
  });
  useEffect(
    () => () => {
      bound.current?.removeEventListener("keydown", moveInList);
      bound.current = null;
    },
    [],
  );
}

/** Whether the page is visible (`document.visibilityState`); polling and clocks stop while it is not (decision 36). */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

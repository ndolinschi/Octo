import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CLOCK_IDLE_MS, NOW_ACTIVE_MS } from "./constants";
import { clockNow, onClockOffset } from "./clock";

/**
 * A ref that always holds the latest `value`, updated in a layout effect (after the commit, before any event or effect can
 * read it). For callbacks and effects that must see current props or state without re-subscribing.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

/**
 * A clock that ticks every `intervalMs` while `active`, and once a minute otherwise. The value is
 * stable between ticks, so memoised children that take it (the transcript) don't re-render on
 * unrelated updates such as scrolling.
 */
export function useNow(active: boolean, intervalMs = NOW_ACTIVE_MS, paused = false): number {
  // The service's clock (P2-12): times it stamped are compared with it, not with a machine clock that is off.
  const [now, setNow] = useState(clockNow);
  useEffect(() => {
    // Paused (a hidden tab or page): no timer at all; the clock catches up when it shows again.
    if (paused) return;
    setNow(clockNow());
    const tick = () => setNow(clockNow());
    const id = window.setInterval(tick, active ? intervalMs : CLOCK_IDLE_MS);
    const off = onClockOffset(tick);
    return () => {
      window.clearInterval(id);
      off();
    };
  }, [active, intervalMs, paused]);
  return now;
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** Calls `onEscape` for Escape presses that nothing inside the page already handled. */
export function useEscape(active: boolean, onEscape: () => void) {
  const handler = useLatest(onEscape);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) handler.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [active, handler]);
}

/**
 * Fades whichever end of a scroller has more content (`data-fade="start end"`, styled by the `fade-x` /
 * `fade-y` utilities): the cue for lists whose scrollbar is hidden so their rows keep the panel's insets.
 * Returns an updater to call after programmatic scrolls.
 */
export function useScrollFade<T extends HTMLElement>(ref: RefObject<T | null>, axis: "x" | "y", onOverflow?: (overflows: boolean) => void): () => void {
  const overflowCb = useLatest(onOverflow);
  const lastOverflow = useRef<boolean | null>(null);
  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const [pos, size, total] = axis === "x" ? [el.scrollLeft, el.clientWidth, el.scrollWidth] : [el.scrollTop, el.clientHeight, el.scrollHeight];
    const fade = [pos > 1 && "start", pos + size < total - 1 && "end"].filter(Boolean).join(" ");
    if ((el.dataset.fade ?? "") !== fade) el.dataset.fade = fade;
    const overflows = total > size + 1;
    if (overflowCb.current && lastOverflow.current !== overflows) {
      lastOverflow.current = overflows;
      overflowCb.current(overflows);
    }
  }, [ref, axis, overflowCb]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
      mo.disconnect();
    };
  }, [ref, update]);
  return update;
}

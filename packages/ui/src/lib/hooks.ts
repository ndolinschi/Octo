import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CLOCK_IDLE_MS, NOW_ACTIVE_MS } from "./constants";
import { clockNow, onClockOffset } from "./clock";
import { streamLegacyBatching } from "./streamPerf";

/** Decision 55 e / Stream 9: streamed text commits at most ~once per frame (~60 FPS at 16 ms). */
export const STREAM_BATCH_MS = 16;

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
 * Event/observer bursts are coalesced with `requestAnimationFrame`. Returns an updater to call after programmatic scrolls.
 */
export function useScrollFade<T extends HTMLElement>(
  ref: RefObject<T | null>,
  axis: "x" | "y",
  onOverflow?: (overflows: boolean) => void,
  options?: { observeMutations?: boolean },
): () => void {
  const overflowCb = useLatest(onOverflow);
  const lastOverflow = useRef<boolean | null>(null);
  const observeMutations = options?.observeMutations !== false;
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
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    update();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    const mo = observeMutations ? new MutationObserver(schedule) : null;
    mo?.observe(el, { childList: true, subtree: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.removeEventListener("scroll", schedule);
      ro.disconnect();
      mo?.disconnect();
    };
  }, [ref, update, observeMutations]);
  return update;
}

/**
 * Layouts a Monaco editor on container resize only while its panel is visible (replacing Monaco's built-in
 * `automaticLayout: true`, which observes and measures even inside `hidden` kept-alive tabs).
 */
export function useAutoLayout(host: RefObject<HTMLElement | null>, layoutable: { layout(): void } | null, visible: boolean): void {
  useEffect(() => {
    const el = host.current;
    if (!el || !layoutable || !visible) return;
    let frame = 0;
    const run = () => {
      frame = 0;
      if (el.clientWidth > 0 && el.clientHeight > 0) layoutable.layout();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [host, layoutable, visible]);
}

/** Coalesces rapid streaming string updates to ~STREAM_BATCH_MS intervals while committing the first non-empty value immediately. */
export function useBatched(value: string): string {
  const [shown, setShown] = useState(value);
  const latest = useRef(value);
  latest.current = value;
  const last = useRef(0);
  const timer = useRef<number | null>(null);
  const raf = useRef<number | null>(null);
  const legacy = streamLegacyBatching();

  useEffect(() => {
    const clearScheduled = () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      if (raf.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf.current);
        raf.current = null;
      }
    };
    if (!value) {
      clearScheduled();
      last.current = 0;
      setShown("");
      return;
    }
    if (legacy) {
      clearScheduled();
      setShown(value);
      return;
    }
    if (!shown) {
      clearScheduled();
      last.current = performance.now();
      setShown(value);
      return;
    }
    if (value === shown || timer.current !== null || raf.current !== null) return;
    const commit = () => {
      raf.current = null;
      last.current = performance.now();
      setShown(latest.current);
    };
    const scheduleFrame = () => {
      timer.current = null;
      if (typeof requestAnimationFrame === "function") raf.current = requestAnimationFrame(commit);
      else commit();
    };
    const wait = Math.max(0, STREAM_BATCH_MS - (performance.now() - last.current));
    if (wait <= 4) scheduleFrame();
    else timer.current = window.setTimeout(scheduleFrame, wait);
  }, [value, shown]);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      if (raf.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf.current);
    };
  }, []);

  return value ? shown : "";
}

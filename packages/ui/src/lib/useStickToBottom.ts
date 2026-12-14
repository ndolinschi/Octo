import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isScrollKey, scrollKeyDir, stickDecision } from "./stickDecision";

/** Further than this from the end, something is cut off below: the reader is no longer at the end. */
const END_TOLERANCE = 2;

/** Window after an upward wheel/key/touch gesture during which gap <= END_TOLERANCE stays released. */
const RELEASE_UP_MS = 400;

/** Declared scroll position state of a transcript scroller. */
export type ScrollPosition = { top: number; atBottom: boolean };

/**
 * Follows new content while the reader is at the end. "At the end" is strict (nothing hidden below, 2px
 * tolerance): a reader who stopped a few lines short always gets Jump to latest, and the last line is
 * never left under the composer. A view hidden by its tab (display: none) keeps its intent: shown again,
 * it returns to the end or its saved reading position. Scroll events of the smooth Jump-to-latest animation are not the reader's.
 */
export function useStickToBottom<T extends HTMLElement>(deps: unknown[], initialStick = true, visible = true) {
  const ref = useRef<T>(null);
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(initialStick);
  const readingTop = useRef<number | null>(null);
  const hidden = useRef(false);
  const gliding = useRef(false);
  const lastTop = useRef(0);
  const lastHeight = useRef(0);
  // The end the smooth glide is aimed at. Separate from `lastHeight`: a scroll event of the glide can read the grown
  // height before the ResizeObserver does, and the growth must still re-aim the glide (scroll-on-send.mjs).
  const glideEnd = useRef(0);
  // The reader has scrolled away themselves: only then does the first render's guess (agent not loaded yet) stop mattering.
  const touched = useRef(false);
  // The reader's own input inside the scroller (stickDecision): when it last happened, and whether a pointer is held on it
  // (dragging the scrollbar, middle-button autoscroll).
  const lastInput = useRef(Number.NEGATIVE_INFINITY);
  const releasedUpAt = useRef(Number.NEGATIVE_INFINITY);
  const touchY = useRef<number | null>(null);
  const pointerHeld = useRef(false);
  useEffect(() => {
    if (!visible) return;
    const inside = (e: Event) => e.target instanceof Node && !!ref.current?.contains(e.target);
    const stopGlide = () => {
      if (!gliding.current) return;
      gliding.current = false;
      const el = ref.current;
      if (el) {
        el.scrollTo({ top: el.scrollTop, behavior: "auto" });
        lastTop.current = el.scrollTop;
        lastHeight.current = el.scrollHeight;
      }
    };
    const releaseUp = (now: number) => {
      const el = ref.current;
      if (!el || el.scrollHeight <= el.clientHeight + 1) return;
      touched.current = true;
      releasedUpAt.current = now;
      readingTop.current = el.scrollTop;
      if (atBottomRef.current) {
        atBottomRef.current = false;
        setAtBottom(false);
      }
    };
    const mark = (e: Event) => {
      if (!inside(e)) return;
      const now = performance.now();
      lastInput.current = now;
      if (e instanceof WheelEvent || e.type === "touchstart") pointerHeld.current = false;
      if (e.type !== "touchend" && e.type !== "beforematch") stopGlide();
      // An upward wheel/trackpad gesture releases stick immediately, before ResizeObserver can snap back on async content growth (e.g. Expand all).
      if (e instanceof WheelEvent) {
        if (e.deltaY < 0) releaseUp(now);
        else if (e.deltaY > 0) releasedUpAt.current = Number.NEGATIVE_INFINITY;
      } else if (e.type === "touchstart" && "touches" in e) {
        touchY.current = (e as TouchEvent).touches[0]?.clientY ?? null;
      } else if (e.type === "touchmove" && "touches" in e) {
        const y = (e as TouchEvent).touches[0]?.clientY;
        if (y !== undefined && touchY.current !== null) {
          if (y > touchY.current + 1) releaseUp(now);
          else if (y < touchY.current - 1) releasedUpAt.current = Number.NEGATIVE_INFINITY;
        }
        touchY.current = y ?? touchY.current;
      } else if (e.type === "touchend") {
        touchY.current = null;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      const t = e.target;
      // Keys typed into a text field move its caret, not the conversation (Alt+↑/↓ jumps release by themselves).
      const typing = t instanceof HTMLElement && (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement);
      if (!typing && isScrollKey(e.key)) {
        const now = performance.now();
        lastInput.current = now;
        if (inside(e) && !e.altKey && !e.ctrlKey && !e.metaKey) {
          stopGlide();
          const dir = scrollKeyDir(e.key);
          if (dir < 0) releaseUp(now);
          else if (dir > 0) releasedUpAt.current = Number.NEGATIVE_INFINITY;
        }
      }
    };
    const onDown = (e: PointerEvent | MouseEvent) => {
      // The scrollbar is the scroller itself; the middle button starts autoscroll anywhere in it.
      if (!inside(e) || (e.button !== 0 && e.button !== 1) || (e.target !== ref.current && e.button !== 1)) return;
      pointerHeld.current = true;
      lastInput.current = performance.now();
      releasedUpAt.current = Number.NEGATIVE_INFINITY;
      stopGlide();
    };
    const onUp = () => {
      if (pointerHeld.current) lastInput.current = performance.now();
      pointerHeld.current = false;
    };
    const onMove = (e: PointerEvent | MouseEvent) => {
      if (pointerHeld.current && e.buttons === 0) onUp();
    };
    // The browser's find selects its match (window.find) or reveals hidden text (beforematch) before it scrolls there.
    const onSelection = () => {
      const s = document.getSelection();
      const node = s && !s.isCollapsed ? s.anchorNode : null;
      if (node && ref.current?.contains(node)) lastInput.current = performance.now();
    };
    const opts = { capture: true, passive: true } as const;
    const events = ["wheel", "touchstart", "touchmove", "touchend", "beforematch"] as const;
    for (const name of events) document.addEventListener(name, mark, opts);
    document.addEventListener("keydown", onKey, opts);
    document.addEventListener("pointerdown", onDown, opts);
    document.addEventListener("mousedown", onDown, opts);
    window.addEventListener("pointermove", onMove, opts);
    window.addEventListener("mousemove", onMove, opts);
    window.addEventListener("pointerup", onUp, opts);
    window.addEventListener("mouseup", onUp, opts);
    window.addEventListener("pointercancel", onUp, opts);
    window.addEventListener("blur", onUp);
    document.addEventListener("selectionchange", onSelection);
    return () => {
      for (const name of events) document.removeEventListener(name, mark, opts);
      document.removeEventListener("keydown", onKey, opts);
      document.removeEventListener("pointerdown", onDown, opts);
      document.removeEventListener("mousedown", onDown, opts);
      window.removeEventListener("pointermove", onMove, opts);
      window.removeEventListener("mousemove", onMove, opts);
      window.removeEventListener("pointerup", onUp, opts);
      window.removeEventListener("mouseup", onUp, opts);
      window.removeEventListener("pointercancel", onUp, opts);
      window.removeEventListener("blur", onUp);
      document.removeEventListener("selectionchange", onSelection);
    };
  }, [visible]);

  const onScroll = useCallback(() => {
    const el = ref.current;
    // Scroll events from hiding/showing the tab (scrollTop reset) say nothing about the reader.
    if (!el || hidden.current || el.clientHeight === 0) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const end = gap <= END_TOLERANCE;
    // Content that got shorter (Markdown replacing plain text, a card resolving) clamps scrollTop by at most shrinkAmt: subtract only that so simultaneous upward scrolls are still recognized.
    const shrinkAmt = Math.max(0, lastHeight.current - el.scrollHeight);
    lastHeight.current = el.scrollHeight;
    const netUp = lastTop.current - el.scrollTop - shrinkAmt;
    const movedUp = netUp > 1;
    lastTop.current = el.scrollTop;
    const now = performance.now();
    if (gliding.current) {
      if (end) {
        gliding.current = false;
      } else if (movedUp && (pointerHeld.current || now - lastInput.current <= 1000)) {
        gliding.current = false;
      } else {
        return;
      }
    }
    // A reflow (the group resized, a tab moved, WebKit re-anchoring) that leaves a following reader short of the end is
    // not the reader scrolling away: only the reader scrolling up lets go.
    const held = pointerHeld.current;
    const decision = stickDecision({
      end,
      following: atBottomRef.current,
      movedUp,
      distance: Math.max(0, netUp),
      page: el.clientHeight,
      sinceInput: held ? 0 : now - lastInput.current,
      releasedUp: now - releasedUpAt.current <= RELEASE_UP_MS,
    });
    // Within the tolerance but short of the very end (WebKit can leave a following view a pixel short): to the end, so the
    // composer growing later moves the column by exactly its own growth (flicker.mjs).
    if (decision === "repin" || (decision === "follow" && atBottomRef.current && gap >= 1)) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
      lastHeight.current = el.scrollHeight;
      if (decision === "repin") return;
    }
    const nextFollow = decision === "follow";
    if (movedUp && !nextFollow) touched.current = true;
    atBottomRef.current = nextFollow;
    readingTop.current = nextFollow ? null : el.scrollTop;
    setAtBottom(nextFollow);
  }, []);

  /** Back to the end if the reader was following, or restore their declared reading position (a hidden tab shown again). */
  const restick = useCallback(() => {
    const el = ref.current;
    if (!el || el.clientHeight === 0) return;
    if (atBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      lastTop.current = el.scrollTop;
      lastHeight.current = el.scrollHeight;
      setAtBottom(true);
    } else if (readingTop.current !== null && Math.abs(el.scrollTop - readingTop.current) > 1) {
      el.scrollTop = readingTop.current;
      lastTop.current = el.scrollTop;
      lastHeight.current = el.scrollHeight;
    }
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = ref.current;
    if (!el) return;
    pointerHeld.current = false;
    releasedUpAt.current = Number.NEGATIVE_INFINITY;
    readingTop.current = null;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const animate =
      smooth && gap > END_TOLERANCE && !window.matchMedia("(prefers-reduced-motion: reduce)").matches && document.documentElement.dataset.motion !== "reduced";
    // A long way to go: jump to a screenful above the end and glide only that, so the glide is short (it ends before
    // more content arrives, and a loaded machine does not leave it halfway).
    if (animate && gap > el.clientHeight) el.scrollTop = el.scrollHeight - 2 * el.clientHeight;
    gliding.current = animate;
    glideEnd.current = el.scrollHeight;
    el.scrollTo({ top: el.scrollHeight, behavior: animate ? "smooth" : "auto" });
    lastTop.current = el.scrollTop;
    lastHeight.current = el.scrollHeight;
    atBottomRef.current = true;
    setAtBottom(true);
  }, []);

  /** Stop following new content (before a programmatic scroll elsewhere). */
  const release = useCallback((top?: number) => {
    gliding.current = false;
    touched.current = true;
    atBottomRef.current = false;
    readingTop.current = top ?? ref.current?.scrollTop ?? readingTop.current;
    setAtBottom(false);
  }, []);

  /** Declared current scroll position and follow state (preserved even if the scroller is momentarily hidden). */
  const snapshot = useCallback((): ScrollPosition | null => {
    const el = ref.current;
    if (el && el.clientHeight > 0 && el.scrollHeight > el.clientHeight) {
      return { top: el.scrollTop, atBottom: atBottomRef.current };
    }
    if (readingTop.current !== null) return { top: readingTop.current, atBottom: false };
    return null;
  }, []);

  // `initialStick` can change after the first render (the agent record arrives): follow it until the reader has moved.
  useLayoutEffect(() => {
    if (!touched.current) atBottomRef.current = initialStick;
  }, [initialStick]);

  useLayoutEffect(() => {
    if (visible && atBottomRef.current && !gliding.current && !pointerHeld.current) scrollToBottom(false);
  }, [visible, ...deps]);

  // Reflow (a group resized, a prompt expanded, the composer shrank) keeps a reader at the bottom there;
  // coming back from hidden (the tab was in the background while the turn went on) returns to the end or reading position.
  const observed = useRef<{ el: Element; child: Element | null; ro: ResizeObserver } | null>(null);
  useEffect(() => {
    if (!visible) {
      observed.current?.ro.disconnect();
      observed.current = null;
      hidden.current = true;
      return;
    }
    const el = ref.current;
    // The content wrapper can be replaced under the same scroller (loading state → transcript): observe the current one.
    if (observed.current?.el === el && observed.current.child === el?.firstElementChild) return;
    observed.current?.ro.disconnect();
    observed.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (el.clientHeight === 0) {
        hidden.current = true;
        return;
      }
      const wasHidden = hidden.current;
      hidden.current = false;
      if (atBottomRef.current && !pointerHeld.current) {
        if (gliding.current && !wasHidden) {
          if (Math.abs(el.scrollHeight - glideEnd.current) > 1) {
            glideEnd.current = el.scrollHeight;
            el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          }
        } else {
          gliding.current = false;
          el.scrollTop = el.scrollHeight;
          lastTop.current = el.scrollTop;
        }
        lastHeight.current = el.scrollHeight;
        if (wasHidden) setAtBottom(true);
      } else if (wasHidden && readingTop.current !== null && Math.abs(el.scrollTop - readingTop.current) > 1) {
        el.scrollTop = readingTop.current;
        lastTop.current = el.scrollTop;
        lastHeight.current = el.scrollHeight;
      }
    });
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    observed.current = { el, child: el.firstElementChild, ro };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `deps` is caller-supplied layout/message keys
  }, [visible, ...deps]);
  useEffect(
    () => () => {
      // Cleared too: a remount (React strict mode, a kept-alive tab) must observe again, not trust a disconnected observer.
      observed.current?.ro.disconnect();
      observed.current = null;
    },
    [],
  );

  return { ref, atBottom, onScroll, scrollToBottom, release, restick, snapshot };
}

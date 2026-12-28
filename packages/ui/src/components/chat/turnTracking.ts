import { reducedMotion } from "../../lib/motion";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useNav } from "../../state/nav";
import { PROMPT_FLASH_MS } from "../../lib/constants";
import { firstTrue } from "../../lib/bisect";
import { useLatest } from "../../lib/hooks";
import { revealTurn } from "./turnReveal";

/** Distance from the scroll area's top at which a prompt counts as stuck (the sticky copy's inset). */
export const STICK_TOP = 8;

const TURN = "[data-turn-id]";
const PROMPT = "[data-prompt]";

/** Clears jump-to-turn prompt flash state (`useTurnRequests`). */
export function clearTurnPromptFlash(flashTimer: { current: number }, flashTarget: { current: HTMLElement | null }): void {
  window.clearTimeout(flashTimer.current);
  flashTimer.current = 0;
  flashTarget.current?.removeAttribute("data-flash");
  flashTarget.current = null;
}

/** Cancels the double-rAF scroll scheduling used by `useTurnRequests`. */
export function cancelTurnScrollFrames(raf1: { current: number }, raf2: { current: number }): void {
  if (raf1.current) cancelAnimationFrame(raf1.current);
  if (raf2.current) cancelAnimationFrame(raf2.current);
  raf1.current = 0;
  raf2.current = 0;
}

function turnsIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TURN)];
}

/**
 * Caches `[data-turn-id]` sections inside `root` across scroll frames, switching to a shallow `childList` observer
 * on the turns container once mounted so streaming token updates inside a turn never invalidate the list.
 */
function createTurnsCache(root: HTMLElement): { get(): HTMLElement[]; disconnect(): void } {
  let cached: HTMLElement[] | null = null;
  let observedContainer: HTMLElement | null = null;
  const mo =
    typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver(() => {
          cached = null;
        });
  const bind = () => {
    if (!mo) return;
    const first = cached?.[0];
    const container = first?.parentElement;
    if (container && container !== observedContainer) {
      mo.disconnect();
      observedContainer = container;
      mo.observe(container, { childList: true });
    } else if (!observedContainer) {
      observedContainer = root;
      mo.observe(root, { childList: true, subtree: true });
    }
  };
  return {
    get: () => {
      if (cached !== null) return cached;
      cached = turnsIn(root);
      if (cached.length > 0 && observedContainer === root) observedContainer = null;
      bind();
      return cached;
    },
    disconnect: () => mo?.disconnect(),
  };
}

/**
 * Reports the request in view (the rail marks it): the newest request whose prompt box is fully visible, else the
 * turn that reaches the band under the top edge. So after sending, the new request is the one in view as soon as its
 * prompt shows, even while the previous turn still fills the top (v6.1 review). `key` changes when turns are added.
 */
export function useViewTurn(root: RefObject<HTMLElement | null>, projectId: string, enabled: boolean, key: unknown, atBottom = false) {
  const nav = useNav();
  const atBottomRef = useLatest(atBottom);
  useEffect(() => {
    const el = root.current;
    if (!enabled || !el) return;
    let frame = 0;
    let lastId: number | null = null;
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    const cache = createTurnsCache(el);
    const measure = () => {
      frame = 0;
      const box = el.getBoundingClientRect();
      if (box.height === 0) return;
      const turns = cache.get();
      const rect = (i: number) => turns[i]?.getBoundingClientRect();
      // Turns are stacked in order, so only those whose box reaches the viewport can hold a prompt that is fully in it:
      // found by bisection instead of measuring every turn from the newest one on each frame of a scroll.
      const below = firstTrue(turns.length, (i) => (rect(i)?.top ?? Infinity) > box.bottom);
      let chosen: HTMLElement | undefined;
      for (let i = below - 1; i >= 0; i--) {
        if ((rect(i)?.bottom ?? -Infinity) < box.top) break;
        const prompt = turns[i]?.querySelector(PROMPT)?.getBoundingClientRect();
        if (prompt && prompt.top >= box.top && prompt.bottom <= box.bottom) {
          chosen = turns[i];
          break;
        }
      }
      chosen ??= turns[firstTrue(turns.length, (i) => (rect(i)?.bottom ?? Infinity) > box.top + STICK_TOP)];
      if (chosen) {
        const messageId = Number(chosen.dataset.turnId);
        if (messageId !== lastId) {
          lastId = messageId;
          nav.setViewTurn({ projectId, messageId });
        }
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const onResize = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      const boxResized = w !== lastW || h !== lastH;
      lastW = w;
      lastH = h;
      if (!boxResized && (atBottomRef.current || el.scrollHeight - el.scrollTop - h <= 4)) return;
      schedule();
    };
    schedule();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(onResize);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("scroll", schedule);
      ro.disconnect();
      cache.disconnect();
    };
  }, [root, projectId, enabled, key, nav, atBottomRef]);

  useEffect(() => () => nav.setViewTurn(null), [nav]);
}

/** Height the pinned copy is assumed to take before it has been measured (3 lines + insets + fade). */
const PINNED_ESTIMATE = 128;

/**
 * The turn whose prompt has scrolled out above the top edge while the turn is still being read.
 * Pinning never shows two prompt boxes: a prompt pins only once its in-flow box is entirely above
 * the scroll area, and the pinned copy (its height incl. the fade is reported through
 * `setPinnedHeight`) gives way as soon as the next turn's prompt would slide under it.
 */
export function useStuckTurn(root: RefObject<HTMLElement | null>): { stuckId: number | null; onScroll(): void; setPinnedHeight(px: number): void } {
  const [stuckId, setStuckId] = useState<number | null>(null);
  const frame = useRef(0);
  const pinned = useRef(PINNED_ESTIMATE);
  const cacheRef = useRef<{ el: HTMLElement; cache: ReturnType<typeof createTurnsCache> } | null>(null);

  const measure = useCallback(() => {
    frame.current = 0;
    const el = root.current;
    if (!el) return;
    if (cacheRef.current?.el !== el) {
      cacheRef.current?.cache.disconnect();
      cacheRef.current = { el, cache: createTurnsCache(el) };
    }
    const top = el.getBoundingClientRect().top;
    // The pinned copy covers [top, top + pinned): a turn ending inside it is done being read.
    const covered = top + pinned.current;
    let next: number | null = null;
    // Turns are in document order: binary-search the first one still reaching below the covered band.
    const turns = cacheRef.current.cache.get();
    let lo = 0;
    let hi = turns.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((turns[mid]?.getBoundingClientRect().bottom ?? Infinity) <= covered) lo = mid + 1;
      else hi = mid;
    }
    const s = turns[lo];
    if (s && s.getBoundingClientRect().top < top) {
      const prompt = s.querySelector(PROMPT);
      if (prompt && prompt.getBoundingClientRect().bottom <= top) next = Number(s.dataset.turnId);
    }
    if (next === null) pinned.current = PINNED_ESTIMATE;
    setStuckId(next);
  }, [root]);

  const onScroll = useCallback(() => {
    if (!frame.current) frame.current = requestAnimationFrame(measure);
  }, [measure]);

  const setPinnedHeight = useCallback(
    (px: number) => {
      const next = px > 0 ? px : PINNED_ESTIMATE;
      if (Math.abs(next - pinned.current) < 1) return;
      pinned.current = next;
      if (px > 0) onScroll();
    },
    [onScroll],
  );

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      cacheRef.current?.cache.disconnect();
      cacheRef.current = null;
    },
    [],
  );
  return { stuckId, onScroll, setPinnedHeight };
}

/**
 * Scrolls to requests the sidebar or palette asked for: a pending one once messages have loaded,
 * and new ones while this conversation is open. The prompt lands just below the top edge and
 * briefly carries `data-flash`.
 */
export function useTurnRequests(opts: {
  root: RefObject<HTMLElement | null>;
  projectId: string;
  enabled: boolean;
  loaded: boolean;
  release(): void;
  /** Brings this conversation's tab to the front first (it may be hidden behind another tab). */
  reveal?: (() => void) | undefined;
}) {
  const nav = useNav();
  const { root, projectId, enabled, loaded, release } = opts;
  const revealRef = useLatest(opts.reveal);
  const flashTimer = useRef(0);
  const flashTarget = useRef<HTMLElement | null>(null);
  const raf1 = useRef(0);
  const raf2 = useRef(0);

  const clearFlash = useCallback(() => clearTurnPromptFlash(flashTimer, flashTarget), []);
  const cancelScrollFrames = useCallback(() => cancelTurnScrollFrames(raf1, raf2), []);

  const scrollTo = useCallback(
    (messageId: number) => {
      const el = root.current;
      const turn = el?.querySelector<HTMLElement>(`[data-turn-id="${messageId}"]`);
      if (!el || !turn) return;
      clearFlash();
      // A far turn is an empty section until mounted (stress P1-6): mount it first, then measure its prompt.
      revealTurn(turn);
      const prompt = turn.querySelector<HTMLElement>(PROMPT) ?? turn;
      // A time separator above the prompt lands in view with it.
      const anchor = turn.querySelector<HTMLElement>("[data-time-sep]") ?? prompt;
      const reduced = reducedMotion();
      release();
      const top = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 2 * STICK_TOP;
      // Glide over short distances only: further than two screens, jump (a long glide reads as lag).
      const far = Math.abs(top - el.scrollTop) > 2 * el.clientHeight;
      el.scrollTo({ top, behavior: reduced || far ? "auto" : "smooth" });
      flashTarget.current = prompt;
      prompt.setAttribute("data-flash", "");
      flashTimer.current = window.setTimeout(() => {
        prompt.removeAttribute("data-flash");
        if (flashTarget.current === prompt) flashTarget.current = null;
      }, PROMPT_FLASH_MS);
    },
    [root, release, clearFlash],
  );

  useEffect(() => {
    if (!enabled || !loaded) return;
    // A hidden tab has no layout to scroll: show it, then scroll once it has been laid out.
    const go = (messageId: number) => {
      cancelScrollFrames();
      revealRef.current?.();
      raf1.current = requestAnimationFrame(() => {
        raf2.current = requestAnimationFrame(() => scrollTo(messageId));
      });
    };
    const pending = nav.takePendingTurn(projectId);
    if (pending) go(pending.messageId);
    const off = nav.onTurnRequest((turn) => {
      if (turn.projectId !== projectId) return;
      nav.takePendingTurn(projectId);
      go(turn.messageId);
    });
    return () => {
      off();
      cancelScrollFrames();
      clearFlash();
    };
  }, [enabled, loaded, nav, projectId, scrollTo, revealRef, cancelScrollFrames, clearFlash]);
}

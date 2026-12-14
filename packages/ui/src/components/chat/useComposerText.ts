import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftBus } from "./draftBus";

/** Decision 62: the text area grows from 1 to 10 lines, then scrolls. Mirrors `.octo-composer-input`'s line height. */
export const COMPOSER_LINE = 22;
export const COMPOSER_MAX_LINES = 10;

export type ComposerDraft = DraftBus;

const px = (v: string): number => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : Number.NaN;
};

/**
 * The text area's height where the engine does not size it (no `field-sizing`: Safari before 26): its content height,
 * at least one line (or the CSS min-height), at most ten lines and never past the CSS max-height (the phone caps the
 * field at min(120px, 20% of the visible height)). Computed-style strings in, px out.
 */
export function fitHeight(scrollHeight: number, lineHeight: string, minHeight: string, maxHeight: string): number {
  const line = px(lineHeight) || COMPOSER_LINE;
  const min = Math.max(line, px(minHeight) || 0);
  const cssMax = px(maxHeight);
  const max = Math.max(min, Number.isNaN(cssMax) ? line * COMPOSER_MAX_LINES : Math.min(cssMax, line * COMPOSER_MAX_LINES));
  return Math.max(min, Math.min(scrollHeight, max));
}

/**
 * P1-5: where the engine sizes a text area to its content (`field-sizing: content`, styles.css "stress: perf"), the height
 * is left to it; measuring (height 0, then scrollHeight) laid a pasted megabyte out twice per keystroke.
 */
const SIZED_BY_CSS = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

/**
 * The composer's text: kept in the shared draft (both composers on one key hear each other), and the text area's
 * height fitted to it (refitted when the width changes the wrapping).
 */
export function useComposerText(draft: ComposerDraft | undefined) {
  const [text, setTextState] = useState(() => draft?.value ?? "");
  const area = useRef<HTMLTextAreaElement>(null);
  const member = useRef<ReturnType<DraftBus["join"]> | null>(null);
  useEffect(() => {
    if (!draft) return;
    const joined = draft.join((heard) => setTextState(heard));
    member.current = joined;
    // The other composer may have been typed in between the first render and this effect.
    setTextState((cur) => (cur === draft.value ? cur : draft.value));
    return () => {
      joined.leave();
      member.current = null;
    };
  }, [draft]);
  // Saved from the event that changes the text, not from an effect: nothing is set in a commit after a keystroke.
  const setText = useCallback((value: string) => {
    setTextState(value);
    member.current?.save(value);
  }, []);

  const metricsRef = useRef<{ line: number; min: number; max: number; lineHeight: string; minHeight: string; maxHeight: string } | null>(null);
  const lastFitRef = useRef<{ text: string; width: number; h: number; raw: number; min: number; max: number } | null>(null);
  const shrinkFrameRef = useRef(0);
  const fit = useCallback((force = false) => {
    const el = area.current;
    if (!el || SIZED_BY_CSS) return;
    const width = el.clientWidth;
    const prev = lastFitRef.current;
    const value = el.value;
    const metrics = (metricsRef.current ??= (() => {
      const s = getComputedStyle(el);
      const line = px(s.lineHeight) || COMPOSER_LINE;
      const min = Math.max(line, px(s.minHeight) || 0);
      const cssMax = px(s.maxHeight);
      const max = Math.max(min, Number.isNaN(cssMax) ? line * COMPOSER_MAX_LINES : Math.min(cssMax, line * COMPOSER_MAX_LINES));
      return { line, min, max, lineHeight: s.lineHeight, minHeight: s.minHeight, maxHeight: s.maxHeight };
    })());

    if (!force && prev && prev.width === width) {
      if (value === "") {
        if (prev.h !== metrics.min) {
          el.style.height = `${metrics.min}px`;
          el.style.overflowY = "hidden";
        }
        lastFitRef.current = { text: "", width, h: metrics.min, raw: metrics.min, min: metrics.min, max: metrics.max };
        return;
      }
      const isAppend = value.length >= prev.text.length && value.startsWith(prev.text);
      if (isAppend) {
        // Already clamped at 10 lines (scrolling): appending more text cannot change height or overflowY.
        if (prev.h >= metrics.max && prev.raw > metrics.max + 1) {
          lastFitRef.current = { ...prev, text: value };
          return;
        }
        // Forward typing below max: read scrollHeight directly without forcing a 0px collapse reflow.
        const raw = el.scrollHeight;
        if (raw <= prev.h + 1) {
          lastFitRef.current = { ...prev, text: value, raw };
          return;
        }
        const h = fitHeight(raw, metrics.lineHeight, metrics.minHeight, metrics.maxHeight);
        if (h !== prev.h) el.style.height = `${h}px`;
        el.style.overflowY = raw > h + 1 ? "auto" : "hidden";
        lastFitRef.current = { text: value, width, h, raw, min: metrics.min, max: metrics.max };
        return;
      }
      // Shrinking while already at 1-line minimum height cannot shrink further.
      if (prev.h <= metrics.min && value.length < prev.text.length) {
        lastFitRef.current = { ...prev, text: value };
        return;
      }
    }

    const measure = () => {
      const top = el.scrollTop;
      el.style.height = "0px";
      const raw = el.scrollHeight;
      const h = fitHeight(raw, metrics.lineHeight, metrics.minHeight, metrics.maxHeight);
      el.style.height = `${h}px`;
      // Scrolls once the text is taller than the box it got (the phone caps it lower than ten lines: CSS max-height).
      el.style.overflowY = raw > h + 1 ? "auto" : "hidden";
      if (el.scrollTop !== top) el.scrollTop = top;
      lastFitRef.current = { text: el.value, width: el.clientWidth, h, raw, min: metrics.min, max: metrics.max };
    };

    if (!force && prev && prev.width === width && value.length < prev.text.length && typeof requestAnimationFrame === "function") {
      if (shrinkFrameRef.current) cancelAnimationFrame(shrinkFrameRef.current);
      shrinkFrameRef.current = requestAnimationFrame(() => {
        shrinkFrameRef.current = 0;
        if (area.current === el) measure();
      });
      return;
    }
    measure();
  }, []);
  useLayoutEffect(() => {
    fit(false);
  }, [text, fit]);
  useEffect(() => {
    const el = area.current;
    if (!el || SIZED_BY_CSS || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      metricsRef.current = null;
      fit(true);
    });
    ro.observe(el);
    return () => {
      if (shrinkFrameRef.current) cancelAnimationFrame(shrinkFrameRef.current);
      ro.disconnect();
    };
  }, [fit]);

  /** Replaces the text and puts the caret at `caret` (default: the end) once it is rendered. */
  const place = useCallback(
    (value: string, caret = value.length) => {
      setText(value);
      requestAnimationFrame(() => {
        area.current?.focus();
        area.current?.setSelectionRange(caret, caret);
      });
    },
    [setText],
  );

  return { text, setText, area, place };
}

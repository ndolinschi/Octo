import { memo, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { composerSpans, hasHighlights, type HighlightKind } from "../../lib/mentions";
import { highlightable } from "../../lib/composerInput";
import { useOptionalCode } from "../../state/code";

const KIND_CLASS: Record<HighlightKind, string> = {
  mention: "octo-mention",
  command: "octo-command",
  "md-heading": "octo-md-heading",
  "md-tag": "octo-md-tag",
};

/** Fast pre-check: `composerSpans` can only match `@` mentions, `/commands`, `#` headings, or `<tags>`. */
const MAY_HIGHLIGHT = /[@/#<]/;

function syncWidth(ta: HTMLTextAreaElement, el: HTMLDivElement): void {
  const width = `${ta.clientWidth}px`;
  if (el.style.width !== width) el.style.width = width;
}

function syncScroll(ta: HTMLTextAreaElement, el: HTMLDivElement): void {
  if (el.scrollTop !== ta.scrollTop) el.scrollTop = ta.scrollTop;
  if (el.scrollLeft !== ta.scrollLeft) el.scrollLeft = ta.scrollLeft;
}

/**
 * Decision 70: the layer under the composer's text area that colors `@file` mentions, `/commands`, and Markdown syntax.
 * It repeats the same characters in the same box (same font, wrapping, padding, scroll position) with metric-safe color/tint
 * only: nothing moves, so the caret, selection, IME composition and undo stay the browser's own, and typing never shifts a line.
 */
export const ComposerHighlight = memo(function ComposerHighlight({
  text,
  area,
  commands,
  onActiveChange,
}: {
  text: string;
  area: RefObject<HTMLTextAreaElement | null>;
  commands?: readonly string[] | undefined;
  onActiveChange?(active: boolean): void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const code = useOptionalCode();
  const spanOptions = useMemo(() => {
    const files = code?.loadedFiles;
    if (!files?.length) return undefined;
    const unique = new Set<string>();
    const dup = new Set<string>();
    for (const f of files) {
      const slash = f.path.lastIndexOf("/");
      const name = slash < 0 ? f.path : f.path.slice(slash + 1);
      if (name.includes(".") || dup.has(name)) continue;
      if (unique.has(name)) {
        unique.delete(name);
        dup.add(name);
      } else {
        unique.add(name);
      }
    }
    return unique.size > 0 ? { knownFiles: unique } : undefined;
  }, [code?.loadedFiles]);

  // P1-5: only a text with something to color is mirrored, and never a huge one (`highlightable`): the mirror's layout was the
  // seconds-long freeze on a pasted log. Plain text without sigils skips regex tokenization and Uint8Array allocation altogether.
  const spans = useMemo(() => {
    if (!text || !highlightable(text) || !MAY_HIGHLIGHT.test(text)) return null;
    const all = composerSpans(text, commands, spanOptions);
    return hasHighlights(all) ? all : null;
  }, [text, commands, spanOptions]);

  const active = spans !== null;
  useLayoutEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);
  useEffect(() => () => onActiveChange?.(false), [onActiveChange]);

  // Match the textarea's exact inner text width (`clientWidth`, excluding its scrollbar gutter) on activation & resize,
  // and keep scroll offsets synchronized on scroll & edit without re-reading `clientWidth` per keystroke.
  useLayoutEffect(() => {
    if (!active) return;
    const ta = area.current;
    const el = layer.current;
    if (!ta || !el) return;
    syncWidth(ta, el);
    const onScroll = () => syncScroll(ta, el);
    const onResize = () => {
      syncWidth(ta, el);
      syncScroll(ta, el);
    };
    ta.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(onResize);
    ro?.observe(ta);
    return () => {
      ta.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [area, active]);

  useLayoutEffect(() => {
    if (!active) return;
    const ta = area.current;
    const el = layer.current;
    if (!ta || !el) return;
    syncScroll(ta, el);
  }, [area, active, spans]);

  if (!spans) return null;

  return (
    <div
      ref={layer}
      aria-hidden
      data-composer-highlight
      className="octo-composer-input pointer-events-none absolute inset-y-0 left-0 overflow-hidden px-3 wrap-anywhere whitespace-pre-wrap text-fg"
    >
      {spans.map((s, i) =>
        s.kind === "text" ? (
          s.text
        ) : (
          <mark key={i} data-kind={s.kind} className={KIND_CLASS[s.kind]}>
            {s.text}
          </mark>
        ),
      )}
      {/* A trailing newline needs a character to take its line, as in the text area. */}
      {text.endsWith("\n") ? "​" : null}
    </div>
  );
});

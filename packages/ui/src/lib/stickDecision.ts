/** The pure part of `useStickToBottom` (`useStickToBottom.ts`): what a scroll event means for a view that follows new content. */

/** How long after the reader's own input (wheel, touch, a scroll key, the scrollbar) a scroll counts as theirs. */
export const READER_INPUT_MS = 1000;

/** Keys that scroll the focused scroller (outside a text field), or move focus into view (Tab). */
const UP_KEYS = new Set(["PageUp", "Home", "ArrowUp"]);
const DOWN_KEYS = new Set(["PageDown", "End", "ArrowDown", " "]);
const SCROLL_KEYS = new Set([...UP_KEYS, ...DOWN_KEYS, "Tab"]);

export function isScrollKey(key: string): boolean {
  return SCROLL_KEYS.has(key);
}

export function scrollKeyDir(key: string): -1 | 1 | 0 {
  if (UP_KEYS.has(key)) return -1;
  if (DOWN_KEYS.has(key)) return 1;
  return 0;
}

/**
 * What one scroll event means for a view that follows new content: `follow` (at the end), `repin` (a following view was
 * moved off the end by something other than the reader: put it back), `let-go` (not following, or the reader went up).
 * WebKit moves `scrollTop` up by itself when content above re-lays out (P1: a long conversation opened 92 px short of the
 * end), with no change of `scrollHeight`, so "scrollTop went down" alone is not the reader: it counts only right after their
 * own input, or when the move is a screenful or more (a page scroll by assistive technology, the browser's find).
 */
export function stickDecision(o: {
  end: boolean;
  following: boolean;
  /** scrollTop went down while the content did not get shorter. */
  movedUp: boolean;
  /** How far it went down, in px. */
  distance: number;
  /** The scroller's visible height. */
  page: number;
  /** ms since the reader's last input inside the scroller (Infinity: none). */
  sinceInput: number;
  /** Reader just initiated an upward gesture/key and has not scrolled back down. */
  releasedUp?: boolean;
}): "follow" | "repin" | "let-go" {
  if (o.end) return o.releasedUp ? "let-go" : "follow";
  if (!o.following) return "let-go";
  const reader = o.sinceInput <= READER_INPUT_MS || o.distance >= o.page * 0.9;
  return o.movedUp && reader ? "let-go" : "repin";
}

import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn";

/**
 * A pane of the window (conversation, side groups): full-bleed on `panel`, no edge, radius or gutter of its own (decision 102).
 * A hairline parts it from the sidebar and from the next pane. Its content keeps the `pane` inset (8px) on every side.
 *
 * Decision 79 — a pane's width comes from the layout state, never from its content: `contain-inline-size` gives the
 * panel no intrinsic width at any flex or grid level above it, and `overflow-clip` (unlike `overflow-hidden`) is not a
 * scroll container, so nothing inside — a focused input at the end of a 400-column line, a scrollIntoView — can scroll
 * the panel sideways and shift the pane.
 */
export const panelClass = "flex min-h-0 min-w-0 flex-col overflow-clip contain-inline-size bg-panel";

export function Panel({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div data-panel className={cn(panelClass, className)} {...rest} />;
}

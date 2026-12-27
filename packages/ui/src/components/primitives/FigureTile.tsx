import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Card } from "./Card";

/**
 * A figure over its name, as a card one can press (decision 102; Home's state tiles). It is a toggle: `pressed` is its state.
 * `quiet` dims the figure of a tile with nothing in it.
 *
 * Not for: a number that does nothing (decision 75: numbers live in Usage).
 */
export function FigureTile(props: { figure: ReactNode; label: string; glyph: ReactNode; quiet?: boolean; pressed: boolean; onClick(): void }) {
  return (
    <Card padding="none">
      <button
        type="button"
        aria-pressed={props.pressed}
        onClick={props.onClick}
        className={cn("flex w-full flex-col gap-1 rounded-[inherit] p-4 text-left press-row focus-inset", props.pressed ? "bg-active" : "hover:bg-hover")}
      >
        <span className={cn("text-figure tabular-nums", props.quiet ? "text-fg-3" : "text-fg")}>{props.figure}</span>
        <span className="flex max-w-full items-center gap-2 text-sm text-fg-2">
          {props.glyph}
          <span className="min-w-0 truncate">{props.label}</span>
        </span>
      </button>
    </Card>
  );
}

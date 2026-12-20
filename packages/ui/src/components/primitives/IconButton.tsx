import type { LucideIcon } from "lucide-react";
import { forwardRef, type ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn";
import { CONTROL, type ControlSize } from "../../lib/controls";
import { Glyph } from "./Glyph";

type Variant = "quiet" | "primary" | "round";
type Tone = "default" | "danger";

const QUIET_TONE: Record<Tone, string> = {
  default: "text-fg-3 hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:text-fg-disabled disabled:opacity-100",
  // Decision 81c: a destructive icon button is quiet with an error-coloured glyph; kept off `text-fg-3` so Tailwind v4 utility order cannot override `text-err`.
  danger: "text-err hover:bg-hover hover:text-err disabled:opacity-50",
};

const VARIANT: Record<Exclude<Variant, "quiet">, string> = {
  primary: "bg-primary text-primary-fg shadow-btn-primary hover:opacity-90 disabled:bg-active disabled:text-fg-3 disabled:shadow-none disabled:opacity-100",
  // The floating circle (jump to latest): overlay surface, hairline via shadow-float; its focus ring composes with the shadow.
  round:
    "rounded-full bg-overlay text-fg-2 shadow-float octo-ring-float hover:text-fg disabled:cursor-not-allowed disabled:text-fg-disabled disabled:opacity-100 forced-colors:border forced-colors:border-[CanvasText]",
};

/**
 * Icon-only button (decision 90). The accessible name is the required `label`; it is also the tooltip (`title`, shown by
 * the app's tooltip layer; `shortcut` adds the key hint).
 *
 * - `size`: xs 24, sm 28 (default), md 32, lg 40 (`lib/controls.ts`); one radius rule per size (6px, 8px at lg).
 * - `variant`: `quiet` (default), `primary` (the filled send/submit button, one per surface), `round` (floating circle).
 * - `tone`: `default` or `danger` (`quiet` with error-coloured glyph, decision 81c).
 * - `round`: make any variant a circle (the send button is `primary` + `round`).
 * - `pressed`: a toggle (`aria-pressed`, the `active` fill).
 * - Touch: a 40px hit area grows around it without changing its size.
 *
 * Not for: a button with a visible label (`Button`), a chip with a value (`Chip`), a row action inside a `ListRow` that
 * must not widen it (put it in the row's `trailing` slot, which is also an `IconButton`).
 */
export type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: LucideIcon;
  label: string;
  size?: ControlSize;
  variant?: Variant;
  tone?: Tone;
  round?: boolean;
  pressed?: boolean;
  shortcut?: string;
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, size = "sm", variant = "quiet", tone = "default", round = false, pressed, shortcut, className, type = "button", ...rest },
  ref,
) {
  const spec = CONTROL[size];
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      {...(shortcut ? { "data-shortcut": shortcut } : {})}
      className={cn(
        "touch-hit inline-flex shrink-0 press items-center justify-center disabled:pointer-events-none",
        spec.square,
        variant === "round" || round ? "rounded-full" : spec.radius,
        variant === "quiet" ? QUIET_TONE[tone] : VARIANT[variant],
        pressed &&
          variant === "quiet" &&
          (tone === "danger" ? "bg-active shadow-[inset_0_0_0_1px_var(--octo-line)]" : "bg-active text-fg shadow-[inset_0_0_0_1px_var(--octo-line)]"),
        className,
      )}
      {...rest}
    >
      <Glyph icon={icon} size={spec.iconGlyph} />
    </button>
  );
});

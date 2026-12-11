import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

/**
 * I1 (polish 2026-12): the leading identity of a two-line row (a provider's or bot's logo, a plugin's or mod's glyph) as a
 * square tile one tone above its surface, the mark centred in it. `md` is 32px for a 20px mark (settings rows, 60px tall);
 * `sm` is 24px for a 16px mark (40px list rows). The tile only frames: the caller passes the mark at the size the tile
 * names (`ProviderMark size={20}`, `Glyph size={16}`), so it never restyles what it holds.
 *
 * Not for: an icon inside a button (`Button icon`), a status (`StateGlyph`), a one-line row's glyph (`ListRow` leading).
 */
export function LeadingTile({ children, size = "md", className }: { children: ReactNode; size?: "sm" | "md"; className?: string }) {
  return (
    <span
      aria-hidden
      data-leading-tile
      className={cn(
        "inline-flex shrink-0 items-center justify-center bg-hover text-fg-2 shadow-[inset_0_0_0_1px_var(--octo-line)]",
        size === "md" ? "size-8 rounded-md" : "size-6 rounded-sm",
        className,
      )}
    >
      {children}
    </span>
  );
}

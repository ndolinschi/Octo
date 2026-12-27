import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

/**
 * The one section heading (decision 90; the audit found six styles).
 *
 * - `level="caption"` (default): `text-xs font-medium` in `fg-2` on a 28px line: the label over a list or a settings group.
 * - `level="title"`: `text-heading` (14px, semibold) in `fg`: the title of a dialog body, a detail pane, a card.
 * - `aside`: right-aligned node on the same line (a count, a quiet button).
 * - `inset`: 8px side padding so the text lines up with the labels of `ListRow`s below it.
 * - `as`: the heading element (`h2` default); the look does not depend on it.
 *
 * Not for: a page title (`text-display` in the page itself), a dialog title (`Dialog` has its own), a table header.
 */
export function SectionHeader(props: {
  children: ReactNode;
  level?: "caption" | "title";
  aside?: ReactNode;
  inset?: boolean;
  as?: "h2" | "h3" | "h4";
  /**
   * - `tight`: settings/side-column 20px caption; an `aside` button overhangs by 2px each way.
   * - `sidebar`: 24px (`h-ctl-xs`) sidebar section caption with 8px left inset (`pl-2`) and 4px right inset (`pr-1`)
   *   so a 24px `IconButton size="xs"` fits with zero vertical overhang and aligns horizontally with `ListRow` trailing actions.
   */
  line?: "tight" | "sidebar";
  id?: string;
  className?: string;
}) {
  const Heading = props.as ?? "h2";
  const title = props.level === "title";
  const tight = props.line === "tight";
  const sidebar = props.line === "sidebar";
  return (
    <div
      data-side-caption={sidebar ? "" : undefined}
      className={cn(
        "flex items-center gap-2",
        sidebar ? "h-ctl-xs pr-1 pl-2" : tight ? "h-5 [&>*:not(h2,h3,h4)]:-my-0.5" : "min-h-ctl-sm",
        !sidebar && props.inset && "px-2",
        title ? "text-heading text-fg" : sidebar ? "text-xs text-fg-3" : "text-xs font-medium text-fg-2",
        props.className,
      )}
    >
      <Heading id={props.id} className="min-w-0 flex-1 truncate">
        {props.children}
      </Heading>
      {props.aside}
    </div>
  );
}

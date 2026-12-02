import { useMemo, type CSSProperties, type RefObject } from "react";
import { filterSections, type PickerRow } from "../../lib/picker";
import { useTabSessionTint } from "../../lib/tabSessionTintPref";
import { Picker } from "../primitives/Picker";

export type AllTabsRow = PickerRow & {
  /** Session tint slot (`0..7`), shown as a 6px dot when session tab tints are enabled. */
  tint?: number | undefined;
};

/** Decision 25's overflow list: every tab of a scrolling strip, searchable (its own chunk, like the "+" picker). */
export function AllTabsPicker(props: { anchor: RefObject<HTMLElement | null>; rows: AllTabsRow[]; onClose(): void }) {
  const showTints = useTabSessionTint();
  const rows = useMemo<PickerRow[]>(() => {
    if (!showTints) return props.rows;
    return props.rows.map((row) => {
      if (row.tint === undefined || row.checked) return row;
      const dot = (
        <span
          aria-hidden
          data-session-tint={row.tint}
          className="octo-session-tint-dot"
          style={{ "--tab-tint": `var(--octo-session-tint-${row.tint})` } as CSSProperties}
        />
      );
      return {
        ...row,
        trailing: row.trailing ? (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {dot}
            {row.trailing}
          </span>
        ) : (
          dot
        ),
      };
    });
  }, [props.rows, showTints]);

  return (
    <Picker
      anchor={props.anchor}
      label="All tabs"
      placeholder="Search open tabs"
      align="end"
      onClose={props.onClose}
      sections={(q) => filterSections([{ title: `${rows.length} tabs`, rows }], q)}
    />
  );
}

import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export type FieldRowField = { id: string; label: string; control: ReactNode; hint?: ReactNode; optional?: boolean };

const COLS = { 1: "@md:grid-cols-1", 2: "@md:grid-cols-2", 3: "@md:grid-cols-3", 4: "@md:grid-cols-4" } as const;

/**
 * Decision 84 a: a row of fields on one grid. Labels share one line, controls share one line (same height, equal tops),
 * hints share a third line so a hint never pushes a field or its neighbours. Each field is a subgrid cell; at narrow
 * container width the fields stack, each still label over control over hint. Needs an ancestor with `@container`
 * (the container query decides when to stack, not the window). A shared `hint` (or `status`) still spans the whole row
 * under the fields, for a single description of the row.
 */
export function FieldRow(props: { fields: readonly FieldRowField[]; hint?: ReactNode; status?: ReactNode; className?: string }) {
  const cols = Math.min(Math.max(props.fields.length, 1), 4) as keyof typeof COLS;
  const perHint = props.fields.some((f) => Boolean(f.hint));
  const span = perHint ? "row-span-3" : "row-span-2";
  return (
    <div data-field-row className={cn("grid grid-cols-1 gap-x-3 gap-y-3", COLS[cols], props.className)}>
      {props.fields.map((f) => (
        <div key={f.id} className={cn(span, "grid min-w-0 grid-rows-subgrid gap-y-1.5")}>
          <label htmlFor={f.id} className="flex items-baseline gap-1.5 self-end text-sm leading-5 text-fg-2">
            {f.label}
            {f.optional && <span className="text-xs text-fg-3">optional</span>}
          </label>
          <div data-field-control className="flex min-w-0 items-center">
            {f.control}
          </div>
          {perHint && <p className="text-xs text-fg-3">{f.hint}</p>}
        </div>
      ))}
      {(props.hint || props.status) && (
        <div className="col-span-full flex flex-col gap-1 text-xs text-fg-3">
          {props.hint && <p>{props.hint}</p>}
          {props.status}
        </div>
      )}
    </div>
  );
}

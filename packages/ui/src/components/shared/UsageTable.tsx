import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { formatTokens } from "../../lib/format";
import { useCopy } from "../../lib/hooksMore";
import { formatUsd } from "../../lib/usage";
import { costCellShort } from "../../lib/usage/costCell";
import { costCellText, usageCsv, usageTotals, type RoleRow, type UsageRow, type UsageTotals } from "../../lib/usage/model";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Skeleton } from "../primitives/Skeleton";

/** A table row: a model, agent, day or project; `nested` rows (roles, a project's models) sit under it, dimmer. */
export type UsageTableRow = UsageRow & {
  nested?: readonly RoleRow[];
  /** The row can be opened (a project in Settings); `open` and `onToggle` drive it, `nestedNote` stands in while its rows load. */
  expandable?: boolean;
  open?: boolean;
  nestedNote?: string;
  /**
   * U4 (polish 2026-12): the row's Budget cell (Settings → Usage and budget), shown when the table has a `budget` column.
   * One instance: pinned to the right end of the name cell on wide tables (it reads as a column under the "Budget" head),
   * its own line under the name on narrow ones, so nothing is clipped on a phone.
   */
  budget?: ReactNode;
  /** `id` of the budget slot (the `#row-budget` deep link). */
  budgetId?: string;
  /** A row with no usage in the period (a project listed only so it can be given a budget): drawn dimmer. */
  quiet?: boolean;
};

/** Width of the Budget slot: "$21.40 / $25.00" in 12px tabular figures, plus the trigger's own padding. */
const BUDGET_W = "w-32";

/** The expand chevron's box; a row without one keeps the same box empty, so every name starts on one edge. */
const CHEVRON_SLOT = "col-start-1 row-start-1 -ml-1 shrink-0 @md/utable:mr-1.5";

/**
 * Two-step responsive collapse using standard container breakpoints:
 * - Wide (`>= @xl/utable`): all 8 columns (Name, Input, Cached, Output, Total, Requests, Cost, Share).
 * - Medium (`@md/utable` .. `< @xl/utable`): Name, Total, Cost, Share (Cost stays a first-class column).
 * - Narrow (`< @md/utable`): Name + compact `in · out · reqs` subline, right-aligned Cost (primary) over Total (dim).
 */
const WIDE = "@max-xl/utable:hidden";
const MED = "@max-md/utable:hidden";
const TH = "h-ctl-sm px-2 text-right text-xs font-normal text-fg-3 whitespace-nowrap";
const TD = "px-2 @max-md/utable:py-1.5 text-right tabular-nums whitespace-nowrap";

function pct(share: number): string {
  return `${(share * 100).toFixed(share > 0 && share < 0.01 ? 1 : 0)}%`;
}

function tokenTitle(n: number, what: string): string {
  return `${n.toLocaleString()} ${what}`;
}

/** The cost as text; "no price" is dotted-underlined and says in its tooltip why and what to do (decision 90: a state explains itself). */
function CostText({ r }: { r: UsageRow }) {
  // U13 (polish 2026-12): spend and a subscription equivalent are two lines ("$0.18" over "≈ $0.62 on subscription", fg-3),
  // the KPI strip's wording, not one "$0.18 + ≈ $0.62" cell.
  if (r.cost.spent !== null && r.cost.spent > 0 && r.cost.equivalent > 0)
    return (
      <>
        {formatUsd(r.cost.spent)}
        <span className="block text-xs font-normal text-fg-3">≈ {formatUsd(r.cost.equivalent)} on subscription</span>
      </>
    );
  const text = costCellShort(r.cost);
  if (r.cost.spent !== null) return <>{text}</>;
  return (
    <span title={costTitle(r)} className="cursor-help underline decoration-dotted underline-offset-2">
      {text}
    </span>
  );
}

function narrowSubline(r: UsageRow): string {
  return `${formatTokens(r.input)} in · ${formatTokens(r.output)} out · ${r.requests.toLocaleString()} ${r.requests === 1 ? "req" : "reqs"}`;
}

function Cells({ r, dim }: { r: UsageRow; dim?: boolean }) {
  const est = r.tokensEstimated ? " (some counts are estimated)" : "";
  const mutedCost = dim || r.cost.spent === null || (r.cost.equivalent > 0 && !r.cost.spent);
  return (
    <>
      <td className={cn(TD, WIDE)} title={tokenTitle(r.input, "input tokens")}>
        {formatTokens(r.input)}
      </td>
      <td className={cn(TD, WIDE)} title={tokenTitle(r.cached, "cached tokens (reused from earlier requests)")}>
        {formatTokens(r.cached)}
      </td>
      <td className={cn(TD, WIDE)} title={tokenTitle(r.output, "output tokens")}>
        {formatTokens(r.output)}
      </td>
      <td className={cn(TD, MED, !dim && "text-fg")} title={`${tokenTitle(r.total, "tokens")}${est}`}>
        {r.tokensEstimated && <span className="text-fg-3">~</span>}
        {formatTokens(r.total)}
      </td>
      <td className={cn(TD, WIDE)} title={tokenTitle(r.requests, r.requests === 1 ? "request" : "requests")}>
        {r.requests.toLocaleString()}
      </td>
      <td className={cn(TD, mutedCost ? "text-fg-3" : "text-fg")} title={r.cost.spent === null ? undefined : costTitle(r)}>
        <span className="block">
          <CostText r={r} />
        </span>
        <span className="hidden pt-0.5 text-xs font-normal text-fg-3 tabular-nums @max-md/utable:block" title={`${tokenTitle(r.total, "tokens")}${est}`}>
          {r.tokensEstimated && <span>~</span>}
          {formatTokens(r.total)}
        </span>
      </td>
    </>
  );
}

function costTitle(r: UsageRow): string {
  if (r.cost.spent === null) {
    const none = "No price is known for this model, so its cost isn't counted. Add it to prices.toml in Octo's data folder.";
    return r.cost.equivalent > 0 ? `${none} The subscription part is not spend.` : none;
  }
  // The cell is short (`costCellShort`); its tooltip keeps the whole sentence.
  if (r.cost.equivalent > 0) return `${costCellText(r.cost)}: the subscription part is not spend`;
  return `$${r.cost.spent.toFixed(4)}${r.cost.estimated ? " (estimated from prices)" : " (reported by the provider)"}`;
}

function Bar({ share }: { share: number }) {
  return (
    <td className={cn("w-16 px-2", MED)} title={`${pct(share)} of the tokens`}>
      {/* 4px tall; the track is the `active` fill and the bar `fg-2`, so both read in dark and light; 2px at least. */}
      <span aria-hidden className="block h-1 w-12 rounded-full bg-active">
        <span className="block h-full min-w-0.5 rounded-full bg-fg-2" style={{ width: `${share * 100}%` }} />
      </span>
    </td>
  );
}

function Body({
  r,
  nested,
  onToggle,
  budget = false,
  chevrons = false,
}: {
  r: UsageTableRow;
  nested: boolean;
  onToggle?: ((key: string) => void) | undefined;
  budget?: boolean;
  /** Some row of the table expands: rows without a chevron reserve its place. */
  chevrons?: boolean;
}) {
  const dim = nested || r.quiet === true;
  const clickable = Boolean(r.expandable && onToggle);
  return (
    <tr
      onClick={clickable ? () => onToggle?.(r.key) : undefined}
      className={cn(
        "h-ctl-md border-t border-line transition-colors duration-fast first:border-t-0 hover:bg-hover",
        dim && "text-fg-3",
        clickable && "cursor-pointer",
      )}
    >
      {/* 6h: the model (or project) names the row's numbers for a screen reader's table navigation. */}
      <th scope="row" className={cn("w-full max-w-0 px-2 text-left font-normal @max-md/utable:py-1.5", nested && "pl-6")}>
        {/* U4 (polish 2026-12): wide — chevron · name · budget on one row; narrow — row 1: chevron · name · budget; row 2: meta spans name+budget (aligned with name). */}
        <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 @max-md/utable:gap-x-1.5">
          {chevrons && !r.expandable && <span aria-hidden className={cn(CHEVRON_SLOT, "size-ctl-xs")} />}
          {r.expandable && (
            <IconButton
              icon={r.open ? ChevronDown : ChevronRight}
              label={`${r.open ? "Collapse" : "Expand"} models for ${r.label}`}
              size="xs"
              aria-expanded={r.open === true}
              className={cn(CHEVRON_SLOT, "@max-md/utable:!size-ctl-xs @max-md/utable:!h-ctl-xs @max-md/utable:!min-h-ctl-xs @max-md/utable:!min-w-ctl-xs")}
              onClick={(e) => {
                e.stopPropagation();
                onToggle?.(r.key);
              }}
            />
          )}
          <span className={cn("col-start-2 row-start-1 min-w-0 truncate", !dim && "text-fg")} title={r.key === r.label ? r.label : `${r.label} (${r.key})`}>
            {r.label}
          </span>
          {budget && !nested && (
            // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- only stops the budget button's click (and its popover's) reaching the row's expand toggle; the button inside is the keyboard target
            <div
              id={r.budgetId}
              // The cell's own clicks (and its popover's, which bubble through React's tree) must not open or close the row.
              onClick={(e) => e.stopPropagation()}
              className={cn(BUDGET_W, "col-start-3 row-start-1 ml-1.5 flex shrink-0 justify-end @max-md/utable:ml-0 @max-md/utable:w-auto")}
            >
              {r.budget}
            </div>
          )}
          <span
            className={cn(
              "col-span-full row-start-2 hidden pt-0.5 text-xs whitespace-nowrap text-fg-3 tabular-nums @max-md/utable:block",
              chevrons && "pl-[calc(var(--spacing-ctl-xs)+0.125rem)]",
            )}
          >
            {narrowSubline(r)}
          </span>
        </div>
      </th>
      <Cells r={r} dim={dim} />
      <Bar share={r.share} />
    </tr>
  );
}

function Head({ first, budget = false }: { first: string; budget?: boolean }) {
  return (
    <thead>
      <tr className="border-b border-line">
        <th scope="col" className="h-ctl-sm w-full max-w-0 px-2 text-left text-xs font-normal text-fg-3">
          {budget ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate">{first}</span>
              <span className={cn(BUDGET_W, "shrink-0 text-right @max-md/utable:hidden")}>Budget</span>
            </span>
          ) : (
            first
          )}
        </th>
        <th scope="col" className={cn(TH, WIDE)}>
          Input
        </th>
        <th scope="col" className={cn(TH, WIDE)}>
          Cached
        </th>
        <th scope="col" className={cn(TH, WIDE)}>
          Output
        </th>
        <th scope="col" className={cn(TH, MED)}>
          Total
        </th>
        <th scope="col" className={cn(TH, WIDE)}>
          Requests
        </th>
        <th scope="col" className={TH}>
          Cost
        </th>
        <th scope="col" aria-label="Share" className={cn("w-16", MED)} />
      </tr>
    </thead>
  );
}

const BAR_W = ["56%", "40%", "64%", "48%"];

/**
 * The table while its rows load (re-test 4, layout shift): the same header, `rows` rows of the real row height (with the
 * narrow layout's second line), the totals row and the CSV line, so the answer replaces it without moving its edges.
 */
export function UsageTableSkeleton({ first = "", rows, budget = false }: { first?: string; rows: number; budget?: boolean }) {
  return (
    <div aria-hidden className="@container/utable flex min-w-0 flex-col">
      <table className="w-full table-auto border-collapse text-sm">
        <Head first={first} budget={budget} />
        <tbody>
          {Array.from({ length: rows + 1 }, (_, i) => (
            <tr key={i} className="h-ctl-md border-t border-line first:border-t-0">
              <td className="w-full max-w-0 px-2 text-left @max-md/utable:py-1.5">
                <span className="flex h-5 items-center">
                  <Skeleton width={i === rows ? "24%" : (BAR_W[i % BAR_W.length] ?? "50%")} />
                </span>
                <span className="invisible hidden pt-0.5 text-xs @max-md/utable:block">0</span>
              </td>
              <td className={cn(TD, WIDE)} />
              <td className={cn(TD, WIDE)} />
              <td className={cn(TD, WIDE)} />
              <td className={cn(TD, MED)}>
                <Skeleton width={32} className="ml-auto" />
              </td>
              <td className={cn(TD, WIDE)} />
              <td className={TD}>
                <Skeleton width={40} className="ml-auto" />
                <span className="invisible hidden pt-0.5 text-xs @max-md/utable:block">0</span>
              </td>
              <td className={cn("w-16 px-2", MED)} />
            </tr>
          ))}
        </tbody>
      </table>
      <div className="h-ctl-sm" />
    </div>
  );
}

/**
 * Decision 86 a: one table, a row per model / agent / day / project — Input · Cached · Output · Total · Requests · Cost
 * and a share bar, a totals row that is the sum of the rows shown, compact numbers with the full value in the tooltip,
 * and "Copy as CSV" (e). Collapses progressively across `@xl/utable` and `@md/utable` so Cost always remains visible.
 */
export function UsageTable({
  first,
  label,
  rows,
  onToggle,
  note,
  footer,
  budget = false,
}: {
  first: string;
  label: string;
  rows: readonly UsageTableRow[];
  onToggle?: (key: string) => void;
  /** A quiet line left of "Copy as CSV". */
  note?: ReactNode;
  footer?: ReactNode;
  /** U4: show the Budget column (each row's `budget` slot). */
  budget?: boolean;
}) {
  const totals: UsageTotals = useMemo(() => usageTotals(rows), [rows]);
  const [copied, copy] = useCopy();
  const chevrons = rows.some((r) => r.expandable);
  const csv = () =>
    usageCsv(
      first,
      rows.flatMap((row) => [{ row }, ...(row.nested ?? []).map((n) => ({ row: n, parent: row.label }))]),
      totals,
    );
  return (
    <div className="@container/utable flex min-w-0 flex-col">
      <table aria-label={label} className="w-full table-auto border-collapse text-sm">
        <Head first={first} budget={budget} />
        {rows.map((r) => (
          <tbody key={r.key} className="border-t border-line first-of-type:border-t-0">
            <Body r={r} nested={false} onToggle={onToggle} budget={budget} chevrons={chevrons} />
            {(r.expandable ? r.open : true) && r.nestedNote && (
              <tr className="h-ctl-sm text-fg-3">
                <td colSpan={8} className="pr-2 pl-[calc(var(--spacing-ctl-xs)+2.375rem)] text-xs @max-md/utable:pl-[calc(var(--spacing-ctl-xs)+1.625rem)]">
                  {r.nestedNote}
                </td>
              </tr>
            )}
            {(r.expandable ? r.open : true) && (r.nested ?? []).map((n) => <Body key={n.key} r={n} nested onToggle={undefined} chevrons={chevrons} />)}
          </tbody>
        ))}
        <tfoot>
          <tr className="h-ctl-md border-t border-line-strong font-medium">
            <th scope="row" className="px-2 text-left font-medium text-fg @max-md/utable:py-1.5">
              Total
            </th>
            <Cells r={{ ...totals, key: "total", label: "Total", share: 1 }} />
            <td className={MED} />
          </tr>
        </tfoot>
      </table>
      <div className="flex min-h-ctl-sm items-center gap-2 px-2 text-xs text-fg-3 phone:min-h-ctl-lg">
        <span className="min-w-0 truncate">{note}</span>
        <Button variant="quiet" size="xs" icon={copied ? Check : Copy} className="-mr-2 ml-auto" onClick={() => copy(csv())}>
          {copied ? "Copied" : "Copy as CSV"}
        </Button>
      </div>
      {totals.unpriced && <p className="px-2 pb-1 text-xs text-fg-3">Total spend excludes models without a configured price in prices.toml.</p>}
      {footer}
    </div>
  );
}

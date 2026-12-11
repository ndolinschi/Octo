import { useMemo } from "react";
import type { UsageReport } from "@octo/agent-client";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { formatTokens } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useDelayedLoading } from "../../lib/hooksMore";
import { budgetState } from "../../lib/modelsMore";
import { roleText } from "../../lib/orchestrator";
import { settingsHref } from "../../lib/route";
import { bucketTokens, daysWithData, fillDays, formatUsd, mergeBy } from "../../lib/usage";
import { chartDays, periodText, placeRoles, usageRows, usageTotals } from "../../lib/usage/model";
import type { UsageView } from "../../lib/usageView";
import { useModelNames } from "../../state/modelNames";
import { useProject } from "../../state/project";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { DayBars } from "../primitives/DayBars";
import { Notice } from "../primitives/Notice";
import { UsageTable, UsageTableSkeleton, type UsageTableRow } from "../shared/UsageTable";
import type { Load, UsageData } from "./useUsage";

/** Height of the daily chart (px). */
const CHART = 64;

const DAY_LABEL_FMT = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const dayLabelCache = new Map<string, string>();
const MAX_DAY_LABEL_CACHE = 512;

export function dayLabel(key: string): string {
  const hit = dayLabelCache.get(key);
  if (hit !== undefined) return hit;
  const d = new Date(`${key}T12:00:00Z`);
  const formatted = Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }) : DAY_LABEL_FMT.format(d);
  if (dayLabelCache.size >= MAX_DAY_LABEL_CACHE) dayLabelCache.clear();
  dayLabelCache.set(key, formatted);
  return formatted;
}

function openBudgetSettings() {
  try {
    window.sessionStorage.setItem("octo:settings-focus", "budget");
  } catch {
    // Storage may be unavailable; hash navigation still opens Usage settings.
  }
  window.location.hash = settingsHref("usage");
}

/**
 * KPI summary strip at the top of the Usage tab (Total spend, Total tokens, Requests, and — when scoped to the open
 * project — Project budget with a 4px meter and a direct jump to `#/settings/usage`).
 */
export function UsageSummaryStrip({ load, view }: { load: Load<UsageData>; view: UsageView }) {
  const { project } = useProject();
  const data = load.status === "ok" ? load.value : null;
  const totals = useMemo(() => (data ? usageTotals(usageRows(data.models.buckets)) : null), [data]);
  if (!totals || totals.total === 0) return null;

  const showBudget = view.scope === "project" && project !== null && project.id !== "__bots__";
  const budget = showBudget ? budgetState(project.spent_usd, project.budget_usd) : null;
  const budgetPct = budget ? Math.min(100, Math.round(budget.share * 100)) : 0;

  const spendPrimary =
    totals.cost.spent !== null ? formatUsd(totals.cost.spent) : totals.cost.equivalent > 0 ? `≈ ${formatUsd(totals.cost.equivalent)}` : "No price";
  const spendMuted = totals.cost.spent === null;

  return (
    <Card surface="raised" padding="md" as="section" aria-label="Usage summary">
      <div className={cn("grid grid-cols-2 gap-3", showBudget ? "@lg/usage:grid-cols-4" : "@sm/usage:grid-cols-3")}>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span
            className="inline-flex items-center gap-1 text-xs text-fg-3"
            title={totals.unpriced ? "Partial — some models in this range have no configured price in prices.toml" : undefined}
          >
            <span>Total spend</span>
            {totals.unpriced && <span aria-label="Partial total: some models are unpriced">(partial)</span>}
          </span>
          <span className={cn("truncate text-heading tabular-nums", spendMuted ? "text-fg-3" : "text-fg")}>{spendPrimary}</span>
          {totals.cost.equivalent > 0 && totals.cost.spent !== null && (
            <span className="truncate text-xs text-fg-3 tabular-nums" title="Estimated subscription value; not counted as spend">
              ≈ {formatUsd(totals.cost.equivalent)} sub
            </span>
          )}
          {totals.cost.equivalent > 0 && totals.cost.spent === null && <span className="truncate text-xs text-fg-3">on subscription</span>}
        </div>

        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs text-fg-3">Total tokens</span>
          <span className="truncate text-heading text-fg tabular-nums" title={`${totals.total.toLocaleString()} tokens`}>
            {totals.tokensEstimated && <span className="text-fg-3">~</span>}
            {formatTokens(totals.total)}
          </span>
          <span className="truncate text-xs text-fg-3 tabular-nums">
            {formatTokens(totals.input)} in · {formatTokens(totals.output)} out
          </span>
        </div>

        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs text-fg-3">Requests</span>
          <span className="truncate text-heading text-fg tabular-nums">{totals.requests.toLocaleString()}</span>
          <span className="truncate text-xs text-fg-3 tabular-nums">
            {totals.requests > 0 ? `~${formatTokens(Math.round(totals.total / totals.requests))} / response` : periodText(view.period)}
          </span>
        </div>

        {showBudget && (
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <span className="min-w-0 truncate text-xs text-fg-3">Project budget</span>
              <Button variant="link" tone="quiet" size="xs" className="shrink-0" onClick={openBudgetSettings}>
                {budget ? "Edit" : "Set budget"}
              </Button>
            </div>
            {budget ? (
              <>
                <span
                  className={cn("truncate text-heading tabular-nums", budget.tone === "err" ? "text-err" : budget.tone === "warn" ? "text-warn" : "text-fg")}
                >
                  {budget.text}
                </span>
                <span
                  role="meter"
                  aria-label="Project budget used"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={budgetPct}
                  className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-active"
                >
                  <span
                    className={cn("block h-full min-w-0.5 rounded-full", budget.share >= 1 ? "bg-err" : budget.share >= 0.8 ? "bg-warn" : "bg-fg-2")}
                    style={{ width: `${Math.min(100, budget.share * 100)}%` }}
                  />
                </span>
                {budget.reached && <span className="truncate text-xs text-err">Budget reached</span>}
              </>
            ) : (
              <>
                <span className="truncate text-sm text-fg-3">No budget set</span>
                <span className="truncate text-xs text-fg-3 tabular-nums">
                  {typeof project.spent_usd === "number" && project.spent_usd > 0 ? `${formatUsd(project.spent_usd)} all-time` : "Optional all-time cap"}
                </span>
              </>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

/** Loading / error / empty, in one place for the views. */
function UsageState({
  load,
  empty,
  first,
  onRetry,
  children,
}: {
  load: Load<UsageData>;
  empty: boolean;
  first: string;
  onRetry: () => void;
  children: React.ReactNode;
}) {
  // Re-test 4: a slow answer shows the table's own shape (real row height); a fast one shows nothing until the rows come.
  const slow = useDelayedLoading(load.status === "loading");
  if (load.status === "loading") return slow ? <UsageTableSkeleton first={first} rows={4} /> : null;
  if (load.status === "error")
    return (
      <Notice
        form="block"
        tone="error"
        title="Couldn't read usage"
        actions={
          <Button size="sm" onClick={onRetry}>
            Retry
          </Button>
        }
      >
        {load.message}. Check that Octo&apos;s local service is running, then try again.
      </Notice>
    );
  // The tab shows its one empty state itself (`usageEmpty`, P1); here an empty report draws nothing.
  if (empty) return null;
  return <>{children}</>;
}

const hasUsage = (r: UsageReport) => r.buckets.some((b) => bucketTokens(b) > 0);

/** The view has loaded and has nothing to show: the tab draws `PanelEmpty` in place of the table (P1, B4). */
export function usageEmpty(load: Load<UsageData>, segment: "model" | "agent" | "day" | "limits"): boolean {
  if (load.status !== "ok" || segment === "limits") return false;
  const data = load.value;
  return !hasUsage(segment === "model" ? data.models : segment === "agent" ? data.breakdown : data.days);
}
const countNote = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** By model (decision 86 a): one row per model; with `roles` the roles that ran on each model sit under it. */
export function UsageByModel({ load, view, onRetry }: { load: Load<UsageData>; view: UsageView; onRetry: () => void }) {
  const { name } = useModelNames();
  const { state } = useProject();
  const data = load.status === "ok" ? load.value : null;
  const placed = useMemo(() => {
    if (!data) return { rows: [] as UsageTableRow[], unplaced: [] };
    const models = usageRows(data.models.buckets, (b) => name(b.label || b.key));
    if (!view.roles || view.scope !== "project") return { rows: models as UsageTableRow[], unplaced: [] };
    // The harness has no model x role report: an agent's role goes under the model its agent record names.
    const modelOf = (id: string) => {
      const a = state.agents[id];
      return a ? (a.served_model ?? a.model) : null;
    };
    const { rows, unplaced } = placeRoles(models, data.breakdown.buckets, modelOf, (b) => roleText(b.label));
    return { rows: rows.map((r) => ({ ...r, nested: r.roles })), unplaced };
  }, [data, name, state.agents, view.roles, view.scope]);
  return (
    <UsageState load={load} first="Model" empty={!data || !hasUsage(data.models)} onRetry={onRetry}>
      <UsageTable
        first="Model"
        label={`Tokens per model, ${periodText(view.period).toLowerCase()}`}
        rows={placed.rows}
        note={`${countNote(placed.rows.length, "model", "models")}, ${view.scope === "project" ? "this project" : "all projects"}`}
        footer={
          placed.unplaced.length > 0 && (
            <p className="px-2 text-xs text-fg-3 tabular-nums">
              Tiers without a known model: {placed.unplaced.map((r) => `${r.label} ${formatTokens(r.total)}`).join(", ")}.
            </p>
          )
        }
      />
    </UsageState>
  );
}

/** By agent (one project: rows merged by role) or By project (all projects). */
export function UsageByAgent({ load, view, onRetry }: { load: Load<UsageData>; view: UsageView; onRetry: () => void }) {
  const data = load.status === "ok" ? load.value : null;
  const rows = useMemo(() => {
    if (!data) return [];
    return view.scope === "project" ? usageRows(mergeBy(data.breakdown.buckets, (b) => roleText(b.label))) : usageRows(data.breakdown.buckets);
  }, [data, view.scope]);
  const first = view.scope === "project" ? "Agent" : "Project";
  return (
    <UsageState load={load} first={first} empty={!data || !hasUsage(data.breakdown)} onRetry={onRetry}>
      <UsageTable
        first={first}
        label={`Tokens per ${first.toLowerCase()}`}
        rows={rows}
        note={countNote(rows.length, first.toLowerCase(), `${first.toLowerCase()}s`)}
      />
    </UsageState>
  );
}

/** By day: the daily chart over the period, and the days that have usage, newest first. */
export function UsageByDay({ load, view, shown, onRetry }: { load: Load<UsageData>; view: UsageView; shown: boolean; onRetry: () => void }) {
  const now = useNow(false, CLOCK_MINUTE_MS, !shown);
  const data = load.status === "ok" ? load.value : null;
  const first = useMemo(() => {
    const buckets = data?.days.buckets;
    if (!buckets || buckets.length === 0) return null;
    let min: string | null = null;
    for (const b of buckets) {
      if (min === null || b.key < min) min = b.key;
    }
    return min;
  }, [data]);
  const span = chartDays(view.period, first, now);
  const days = useMemo(() => fillDays(data?.days ?? null, span, now), [data, span, now]);
  const rows = useMemo(() => (data ? usageRows(data.days.buckets, (b) => dayLabel(b.key), "key-desc") : []), [data]);
  const multiDay = view.period !== "today" && view.period !== "session";
  const activeDays = useMemo(() => daysWithData(days), [days]);
  const chartItems = useMemo(
    () =>
      days.map((d) => {
        const label = dayLabel(d.key);
        return {
          key: d.key,
          value: d.total,
          text: d.total
            ? `${label}: ${formatTokens(d.total)} tokens, ${formatTokens(d.input)} in, ${formatTokens(d.output)} out, ${d.requests} ${d.requests === 1 ? "response" : "responses"}`
            : `${label}: no usage`,
        };
      }),
    [days],
  );
  return (
    <UsageState load={load} first="Day" empty={!data || !hasUsage(data.days)} onRetry={onRetry}>
      {(activeDays >= 2 || multiDay) && (
        <section aria-label="Tokens per day" className="min-w-0 px-2">
          {activeDays >= 2 ? (
            <DayBars
              label={`Tokens per day, last ${span} days`}
              height={CHART}
              ticks={[dayLabel(days[0]?.key ?? ""), dayLabel(days[days.length - 1]?.key ?? "")]}
              days={chartItems}
              summary={`${activeDays} of ${span} days with usage`}
            />
          ) : (
            // One day is not a trend: say what there is instead of drawing a lone bar.
            <p className="text-xs text-fg-3">The daily chart appears once a second day has usage.</p>
          )}
        </section>
      )}
      <UsageTable
        first="Day"
        label={`Tokens per day, ${periodText(view.period).toLowerCase()}`}
        rows={rows}
        note={countNote(rows.length, "day with usage", "days with usage")}
      />
    </UsageState>
  );
}

import type { Project, UsageReport } from "@octo/agent-client";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useDelayedLoading } from "../../lib/hooksMore";
import { usePhone } from "../../lib/phone";
import { periodRange, usageRows, USAGE_PERIODS, type UsageRow } from "../../lib/usage/model";
import { SESSION_STARTED_AT, type UsagePeriod } from "../../lib/usageView";
import { useApp } from "../../state/app";
import { useModelNames } from "../../state/modelNames";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { Segmented } from "../primitives/Segmented";
import { UsageTable, UsageTableSkeleton, type UsageTableRow } from "../shared/UsageTable";
import { SettingsGroup } from "./parts";

const DAY_MS = 86_400_000;

type Models = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; report: UsageReport };

// U5 (polish 2026-12): the period is a segmented control on the caption line (its own line under the caption on a phone),
// not a 256px select row. Short labels so the five periods fit a phone's width; the full label is each segment's tooltip.
const SHORT: Record<UsagePeriod, string> = { session: "Session", today: "Today", "7d": "7d", "30d": "30d", all: "All" };
const PERIOD_SEGMENTS = USAGE_PERIODS.map((p) => ({ id: p.id, label: SHORT[p.id], title: p.label }));

/** A project with no usage in the period: listed (quiet) so it can still be given a budget (U4). */
function zeroRow(p: Project): UsageTableRow {
  const row: UsageRow = {
    key: p.id,
    label: p.name,
    input: 0,
    cached: 0,
    output: 0,
    total: 0,
    requests: 0,
    cost: { spent: 0, equivalent: 0, estimated: false },
    share: 0,
    tokensEstimated: false,
  };
  return { ...row, quiet: true };
}

/**
 * Decision 86 c: Settings → Usage and budget — tokens, requests and cost for all projects, one row per project that
 * opens to its models (read when opened, `group=model&project=`). Same table as the Usage tab. U4 (polish 2026-12): with
 * `renderBudget` it carries the Budget column, and lists every project of `projectsById` (those without usage in the
 * period quiet), so one table replaces the old usage table + "Project budgets" list. Shares its all-time spend with
 * `UsageSection` so the budget cells avoid a second request.
 */
export function UsageByProject({
  holdFooter,
  onSettled,
  onAllTimeCost,
  projectsById,
  renderBudget,
  budgetAnchorId,
  footer,
}: {
  holdFooter: boolean;
  onSettled(settled: boolean): void;
  /** Emitted when the `"all"` period loads so the budget cells reuse the same report without a second request. */
  onAllTimeCost?: (cost: Record<string, number | null>) => void;
  /** Full project records (budget, spend); `null` while they load — the table waits for them so no row appears late. */
  projectsById?: ReadonlyMap<string, Project> | null;
  /** U4: the Budget cell of a project's row. */
  renderBudget?: (project: Project) => ReactNode;
  /** The project whose budget cell carries `id="row-budget"` (search results and "Set budget" deep links). */
  budgetAnchorId?: string | null;
  /** More footer under the table's own note (the budget note). */
  footer?: ReactNode;
}) {
  const { bridge, projects } = useApp();
  const { name } = useModelNames();
  const [period, setPeriod] = useState<UsagePeriod>("all");
  const phone = usePhone();
  const [report, setReport] = useState<{ status: "loading" } | { status: "error"; message: string } | { status: "ok"; value: UsageReport }>({
    status: "loading",
  });
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [models, setModels] = useState<Record<string, Models>>({});
  const [attempt, setAttempt] = useState(0);
  const genRef = useRef(0);
  // Re-read when the UTC day turns, not every minute: every period but "session" is bounded by whole days.
  const day = Math.floor(useNow(false, CLOCK_MINUTE_MS) / DAY_MS);
  const range = useMemo(() => periodRange(period, day * DAY_MS, SESSION_STARTED_AT), [period, day]);
  const pick = (p: UsagePeriod) => {
    if (p === period) return;
    genRef.current += 1;
    setPeriod(p);
    setOpen(new Set());
    setModels({});
  };
  const retry = () => {
    genRef.current += 1;
    setReport({ status: "loading" });
    setAttempt((n) => n + 1);
  };
  useEffect(() => {
    let live = true;
    const gen = ++genRef.current;
    bridge.getUsage({ ...range, group: "project" }).then(
      (value) => {
        if (!live || gen !== genRef.current) return;
        setReport({ status: "ok", value });
        if (period === "all" && onAllTimeCost) {
          onAllTimeCost(Object.fromEntries(value.buckets.map((b) => [b.key, b.cost_usd])));
        }
        onSettled(true);
      },
      (e: unknown) => {
        if (!live || gen !== genRef.current) return;
        setReport({ status: "error", message: errorMessage(e) });
        onSettled(true);
      },
    );
    return () => {
      live = false;
      genRef.current += 1;
    };
  }, [bridge, range, period, attempt, onAllTimeCost, onSettled]);
  const waiting = report.status === "loading" || (report.status === "ok" && projectsById === null);
  const slow = useDelayedLoading(waiting);
  const toggle = (id: string) => {
    const opening = !open.has(id);
    setOpen((s) => {
      const next = new Set(s);
      if (opening) next.add(id);
      else next.delete(id);
      return next;
    });
    if (!opening || models[id]?.status === "ok" || models[id]?.status === "loading") return;
    const reqGen = genRef.current;
    setModels((m) => ({ ...m, [id]: { status: "loading" } }));
    bridge.getUsage({ ...range, group: "model", project: id }).then(
      (r) => {
        if (reqGen !== genRef.current) return;
        setModels((m) => ({ ...m, [id]: { status: "ok", report: r } }));
      },
      (e: unknown) => {
        if (reqGen !== genRef.current) return;
        setModels((m) => ({ ...m, [id]: { status: "error", message: errorMessage(e) } }));
      },
    );
  };
  const budgets = renderBudget !== undefined;
  const rows: UsageTableRow[] = useMemo(() => {
    if (report.status !== "ok") return [];
    const budgetOf = (id: string): Partial<UsageTableRow> => {
      const proj = renderBudget ? projectsById?.get(id) : undefined;
      if (!proj || !renderBudget) return {};
      return { budget: renderBudget(proj), ...(id === budgetAnchorId ? { budgetId: "row-budget" } : {}) };
    };
    const used = usageRows(report.value.buckets).map((r): UsageTableRow => {
      const m = models[r.key];
      const isOpen = open.has(r.key);
      return {
        ...r,
        expandable: true,
        open: isOpen,
        ...budgetOf(r.key),
        ...(isOpen && m?.status === "ok" ? { nested: usageRows(m.report.buckets, (b) => name(b.label || b.key)) } : {}),
        ...(isOpen && (!m || m.status === "loading") ? { nestedNote: "Reading models…" } : {}),
        ...(isOpen && m?.status === "error" ? { nestedNote: `Couldn't read this project's models: ${m.message}. Close the row and open it again.` } : {}),
      };
    });
    if (!budgets || !projectsById) return used;
    const seen = new Set(used.map((r) => r.key));
    const idle = [...projectsById.values()]
      .filter((p) => !seen.has(p.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({ ...zeroRow(p), ...budgetOf(p.id) }));
    return [...used, ...idle];
  }, [report, models, open, name, projectsById, renderBudget, budgetAnchorId, budgets]);
  const usedCount = report.status === "ok" ? report.value.buckets.length : 0;
  const empty = report.status === "ok" && !waiting && rows.length === 0;
  const note =
    rows.length > usedCount
      ? `${usedCount} of ${rows.length} projects with usage in this period`
      : `${rows.length} ${rows.length === 1 ? "project" : "projects"}`;
  const periodControl = <Segmented size="xs" label="Period" options={PERIOD_SEGMENTS} value={period} onChange={pick} />;
  return (
    <SettingsGroup
      label="Usage by project"
      id="row-usage"
      // On a phone the period's 44px targets do not fit the caption's 20px line (they ran into the table and cut the
      // caption to "Usage by p…"), so the period gets its own line under the caption there.
      aside={phone ? undefined : periodControl}
      toolbar={phone ? periodControl : undefined}
      footer={
        holdFooter ? undefined : (
          <div className="flex flex-col gap-1">
            <p>Tokens as each model reported them. On a subscription, cost shows what it would have been.</p>
            {footer}
          </div>
        )
      }
    >
      {/* The cells' own 8px plus 4px here land the table's first and last text on the rows' edges (`settings-inset`, 12) with no top gap against the row hairline. */}
      <div className="px-1">
        {/* Not for a fast answer (no flash); the rows' own height, one per project the app knows. Nothing under the table is shown
            until it has answered (`holdFooter`, UsageSection), so the real rows replacing these move nothing. */}
        {waiting && slow && <UsageTableSkeleton first="Project" budget={budgets} rows={Math.min(Math.max(projects?.length ?? 3, 1), 8)} />}
        {report.status === "error" && (
          <div className="px-2 py-3">
            <Notice
              tone="error"
              action={
                <Button variant="link" size="xs" onClick={retry}>
                  Retry
                </Button>
              }
            >
              Couldn&apos;t read usage: {report.message}. Check that Octo&apos;s local service is running, then retry.
            </Notice>
          </div>
        )}
        {empty && <p className="px-2 py-3 text-sm text-fg-3">No usage in this period. Tokens appear here after a project gets a model response.</p>}
        {report.status === "ok" && !waiting && !empty && (
          <UsageTable first="Project" label="Usage per project" rows={rows} onToggle={toggle} budget={budgets} note={note} />
        )}
      </div>
    </SettingsGroup>
  );
}

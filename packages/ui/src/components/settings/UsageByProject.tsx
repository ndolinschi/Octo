import type { Project, UsageReport } from "@octo/agent-client";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useDelayedLoading } from "../../lib/hooksMore";
import { budgetState } from "../../lib/modelsMore";
import { periodRange, usageRows, USAGE_PERIODS } from "../../lib/usage/model";
import { SESSION_STARTED_AT, type UsagePeriod } from "../../lib/usageView";
import { useApp } from "../../state/app";
import { useModelNames } from "../../state/modelNames";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { Select } from "../primitives/Select";
import { UsageTable, UsageTableSkeleton, type UsageTableRow } from "../shared/UsageTable";
import { SELECT_W, SettingsGroup, SettingsRow } from "./parts";
import { resolvedSpend } from "./usageText";

const DAY_MS = 86_400_000;

type Models = { status: "loading" } | { status: "error"; message: string } | { status: "ok"; report: UsageReport };

/**
 * Decision 86 c: Settings → Usage and budget — tokens, requests and cost for all projects, one row per project that
 * opens to its models (read when opened, `group=model&project=`). Same table as the Usage tab, with optional inline
 * budget badges and shared all-time spend reporting so `UsageSection` avoids a duplicate network fetch.
 */
export function UsageByProject({
  holdFooter,
  onSettled,
  onAllTimeCost,
  projectsById,
}: {
  holdFooter: boolean;
  onSettled(settled: boolean): void;
  /** Emitted when the `"all"` period loads so project budgets reuse the same report without a second request. */
  onAllTimeCost?: (cost: Record<string, number | null>) => void;
  /** Full project records, used to render inline `$spent / $budget` status badges beside each project name. */
  projectsById?: ReadonlyMap<string, Project>;
}) {
  const { bridge, projects } = useApp();
  const { name } = useModelNames();
  const [period, setPeriod] = useState<UsagePeriod>("all");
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
  const slow = useDelayedLoading(report.status === "loading");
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
  const rows: UsageTableRow[] = useMemo(() => {
    if (report.status !== "ok") return [];
    return usageRows(report.value.buckets).map((r) => {
      const m = models[r.key];
      const isOpen = open.has(r.key);
      const proj = projectsById?.get(r.key);
      const spent = proj ? resolvedSpend(proj.spent_usd, period === "all" ? r.cost.spent : undefined) : undefined;
      const budget = proj ? budgetState(spent ?? proj.spent_usd, proj.budget_usd) : null;
      const badge = budget ? (
        <span
          className={cn(
            "shrink-0 rounded-xs bg-active px-1.5 py-0.5 text-xs tabular-nums",
            budget.tone === "err" ? "text-err" : budget.tone === "warn" ? "text-warn" : "text-fg-3",
          )}
          title={budget.reached ? `Project budget reached (${budget.text})` : `Project budget: ${budget.text}`}
        >
          {budget.text}
        </span>
      ) : undefined;
      return {
        ...r,
        expandable: true,
        open: isOpen,
        ...(badge !== undefined ? { badge } : {}),
        ...(isOpen && m?.status === "ok" ? { nested: usageRows(m.report.buckets, (b) => name(b.label || b.key)) } : {}),
        ...(isOpen && (!m || m.status === "loading") ? { nestedNote: "Reading models…" } : {}),
        ...(isOpen && m?.status === "error" ? { nestedNote: `Couldn't read this project's models: ${m.message}. Close the row and open it again.` } : {}),
      };
    });
  }, [report, models, open, name, projectsById, period]);
  const empty = report.status === "ok" && rows.length === 0;
  return (
    <SettingsGroup
      label="Usage by project"
      id="row-usage"
      footer={holdFooter ? undefined : "Tokens as each model reported them. On a subscription, cost shows what it would have been."}
    >
      <SettingsRow
        title="Period"
        htmlFor="usage-period"
        control={
          <div className={SELECT_W}>
            <Select
              size="sm"
              id="usage-period"
              label="Period"
              value={period}
              options={USAGE_PERIODS.map((p) => ({ value: p.id, label: p.label }))}
              onChange={(v) => {
                const next = USAGE_PERIODS.find((p) => p.id === v);
                if (next) pick(next.id);
              }}
            />
          </div>
        }
      />
      {/* The cells' own 8px plus 4px here land the table's first and last text on the rows' edges (`settings-inset`, 12) with no top gap against the row hairline. */}
      <div className="px-1">
        {/* Not for a fast answer (no flash); the rows' own height, one per project the app knows. Nothing under the table is shown
            until it has answered (`holdFooter`, UsageSection), so the real rows replacing these move nothing. */}
        {report.status === "loading" && slow && <UsageTableSkeleton first="Project" rows={Math.min(Math.max(projects?.length ?? 3, 1), 8)} />}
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
        {report.status === "ok" && !empty && (
          <UsageTable
            first="Project"
            label="Usage per project"
            rows={rows}
            onToggle={toggle}
            note={`${rows.length} ${rows.length === 1 ? "project" : "projects"}`}
          />
        )}
      </div>
    </SettingsGroup>
  );
}

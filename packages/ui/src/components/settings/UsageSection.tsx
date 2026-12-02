import type { Limit, Project, ProjectInput } from "@octo/agent-client";
import { X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useDelayedLoading, usePageVisible } from "../../lib/hooksMore";
import { budgetState, parseBudget } from "../../lib/modelsMore";
import { useApp } from "../../state/app";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { SkeletonList } from "../primitives/Skeleton";
import { TextField } from "../primitives/TextField";
import { LimitsList } from "../shared/LimitsList";
import { CONTROL_W, LoadErrorRow, SaveStatus, SettingsGroup, SettingsRow } from "./parts";
import { byName } from "./scope";
import { UsageByProject } from "./UsageByProject";
import { useProjectDetails } from "./useProjectDetails";
import { useSave } from "./useSave";
import { resolvedSpend, spendText } from "./usageText";

type Update = (id: string, patch: Partial<ProjectInput>) => Promise<void>;
type LimitsLoad = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; limits: Limit[] };

const BUDGET_FOOTER =
  "A budget caps a project's total spending (not per month). It is checked between steps, so a step already running can go over. Subscription use is not counted.";

/**
 * Settings → Usage and budget:
 * 1. `UsageByProject` (all-time usage table with inline budget badges, sharing its `"all"` fetch with project budgets).
 * 2. `API rate limits` (shared `LimitsList` with humanized provider names, 4px meters, live countdowns, and Stale badges).
 * 3. `Project budgets` (one cohesive group listing each project's spend, 4px meter, `parseBudget` input, and Clear action).
 */
export function UsageSection({ projectId }: { projectId: string | null }) {
  const { details, update, retry } = useProjectDetails();
  const [allTimeCost, setAllTimeCost] = useState<Record<string, number | null>>({});
  // Re-test 4 (CLS 0.30 at 640px): the table's rows, the limits and the budget arrive at different times. Everything under
  // the table waits (mounted, hidden) until all three have answered, then appears at once, so nothing on screen moves;
  // a slow load shows a placeholder at the bottom, which nothing follows.
  const [usageSettled, setUsageSettled] = useState(false);
  const [limitsSettled, setLimitsSettled] = useState(false);
  const below = usageSettled && limitsSettled && details.status !== "loading";
  const slow = useDelayedLoading(!below);

  const handleAllTimeCost = useCallback((next: Record<string, number | null>) => {
    setAllTimeCost(next);
  }, []);

  const sortedProjects = useMemo(() => (details.status === "ready" ? [...details.projects].sort(byName) : []), [details]);
  const projectsById = useMemo(() => new Map(sortedProjects.map((p) => [p.id, p])), [sortedProjects]);

  // Anchor `#row-budget` on the currently open project (else the first project) so search results, ProjectStatus, and
  // UsagePanel deep links scroll directly to it and focus its budget field.
  const anchorProjectId = useMemo(() => {
    if (sortedProjects.length === 0) return null;
    return sortedProjects.find((p) => p.id === projectId)?.id ?? sortedProjects[0]?.id ?? null;
  }, [sortedProjects, projectId]);

  useEffect(() => {
    if (!below) return;
    let target: string | null = null;
    try {
      target = window.sessionStorage.getItem("octo:settings-focus");
      if (target === "budget") window.sessionStorage.removeItem("octo:settings-focus");
    } catch {
      return;
    }
    if (target !== "budget") return;
    const id = window.setTimeout(() => {
      const row = document.getElementById("row-budget");
      row?.scrollIntoView({ block: "center" });
      row?.querySelector<HTMLElement>("input, button")?.focus({ preventScroll: true });
    }, 80);
    return () => window.clearTimeout(id);
  }, [below]);

  const budgetFooter = details.status === "ready" && details.more > 0 ? `${BUDGET_FOOTER} ${details.more} older projects are not listed.` : BUDGET_FOOTER;

  return (
    <>
      <UsageByProject holdFooter={!below} onSettled={setUsageSettled} onAllTimeCost={handleAllTimeCost} projectsById={projectsById} />
      {!below && slow && usageSettled && <SkeletonList count={2} size="lg" twoLine />}
      {/* B (b): the table and the row groups take the same column, so Usage has one left and one right edge. */}
      <div hidden={!below} className="flex flex-col gap-6">
        <ApiLimitsGroup visible={below} onSettled={setLimitsSettled} />
        <SettingsGroup label="Project budgets" id={anchorProjectId === null ? "row-budget" : undefined} footer={budgetFooter}>
          {details.status === "loading" && <SkeletonList count={1} size="lg" twoLine />}
          {details.status === "error" && (
            <LoadErrorRow what="projects" message={details.message} hint="Check that Octo's local service is running, then retry." onRetry={retry} />
          )}
          {details.status === "ready" && sortedProjects.length === 0 && (
            <SettingsRow title="No projects yet" description="Each project you create can be given a spending cap here." />
          )}
          {sortedProjects.map((p) => (
            <ProjectBudgetRow
              key={p.id}
              project={p}
              current={sortedProjects.length > 1 && p.id === projectId}
              rowId={p.id === anchorProjectId ? "budget" : undefined}
              usage={allTimeCost[p.id]}
              update={update}
            />
          ))}
        </SettingsGroup>
      </div>
    </>
  );
}

function ProjectBudgetRow({
  project: p,
  current,
  rowId,
  usage,
  update,
}: {
  project: Project;
  current: boolean;
  rowId?: string | undefined;
  usage: number | null | undefined;
  update: Update;
}) {
  const [saved, run, clear] = useSave();
  const [draft, setDraft] = useState<string | null>(null);
  const id = useId();
  const stored = p.budget_usd != null ? String(p.budget_usd) : "";
  const value = draft ?? stored;
  const parsed = parseBudget(value);
  const invalid = Number.isNaN(parsed);
  const effectiveSpend = resolvedSpend(p.spent_usd, usage);
  const budget = budgetState(effectiveSpend ?? p.spent_usd, p.budget_usd);
  const budgetPct = budget ? Math.min(100, Math.round(budget.share * 100)) : 0;

  const commit = () => {
    if (draft === null || invalid) return;
    const currentBudget = p.budget_usd ?? null;
    if (parsed === currentBudget) {
      setDraft(null);
      return;
    }
    void run(() => update(p.id, { budget_usd: parsed })).then((ok) => ok && setDraft(null));
  };

  const removeBudget = () => {
    clear();
    void run(() => update(p.id, { budget_usd: null })).then((ok) => ok && setDraft(null));
  };

  const hasBudget = p.budget_usd != null;

  return (
    <SettingsRow
      {...(rowId !== undefined ? { rowId } : {})}
      title={
        <span className="inline-flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate">{p.name}</span>
          {current && <span className="shrink-0 rounded-xs bg-active px-1.5 py-0.5 text-xs font-normal text-fg-2">Current</span>}
        </span>
      }
      htmlFor={id}
      description={
        invalid ? (
          <Notice tone="error">A positive amount in USD, or empty for no budget.</Notice>
        ) : (
          <div className="flex flex-col gap-1.5">
            <span className={cn("tabular-nums", budget?.tone === "err" ? "text-err" : budget?.tone === "warn" ? "text-warn" : undefined)}>
              {spendText(p.spent_usd, usage, stored)}
            </span>
            {budget && (
              <span
                role="meter"
                aria-label={`Budget used for ${p.name}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={budgetPct}
                className="block h-1 w-full max-w-64 overflow-hidden rounded-full bg-active"
              >
                <span
                  className={cn("block h-full min-w-0.5 rounded-full", budget.share >= 1 ? "bg-err" : budget.share >= 0.8 ? "bg-warn" : "bg-fg-2")}
                  style={{ width: `${Math.min(100, budget.share * 100)}%` }}
                />
              </span>
            )}
          </div>
        )
      }
      status={<SaveStatus state={saved} />}
      control={
        <div className="flex items-center gap-1.5">
          <div className={CONTROL_W.sm}>
            <TextField
              size="sm"
              id={id}
              inputMode="decimal"
              value={value}
              leading="$"
              placeholder="No budget"
              aria-label={`Budget for ${p.name}, in USD`}
              aria-invalid={invalid || undefined}
              onChange={(e) => {
                // B11: an edit takes back the last "Saved", so it never sits beside a new validation error.
                clear();
                setDraft(e.target.value);
              }}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") commit();
                if (e.key === "Escape" && draft !== null) {
                  e.preventDefault();
                  clear();
                  setDraft(null);
                }
              }}
              className="tabular-nums"
            />
          </div>
          {hasBudget && <IconButton icon={X} size="sm" label={`Remove budget for ${p.name}`} onClick={removeBudget} />}
        </div>
      }
    />
  );
}

function ApiLimitsGroup({ visible, onSettled }: { visible: boolean; onSettled(settled: boolean): void }) {
  const { bridge } = useApp();
  const [load, setLoad] = useState<LimitsLoad>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const pageVisible = usePageVisible();
  const hasLimits = load.status === "ready" && load.limits.length > 0;
  const now = useNow(true, undefined, !pageVisible || !visible || !hasLimits);
  useEffect(() => {
    let live = true;
    bridge.getLimits().then(
      (limits) => {
        if (!live) return;
        setLoad({ status: "ready", limits });
        onSettled(true);
      },
      (e: unknown) => {
        if (!live) return;
        setLoad({ status: "error", message: errorMessage(e).replace(/\.$/, "") });
        onSettled(true);
      },
    );
    return () => {
      live = false;
    };
  }, [bridge, attempt, onSettled]);
  return (
    <SettingsGroup label="API rate limits" id="row-limits">
      {load.status === "loading" && <SkeletonList count={1} size="lg" twoLine />}
      {load.status === "error" && (
        <LoadErrorRow
          what="API rate limits"
          message={load.message}
          hint="Retry once Octo's local service is running."
          onRetry={() => {
            setLoad({ status: "loading" });
            setAttempt((n) => n + 1);
          }}
        />
      )}
      {load.status === "ready" && load.limits.length === 0 && (
        <SettingsRow title="No API rate limits reported yet" description="Rate limits appear after the first model answer that reports them." />
      )}
      {load.status === "ready" && load.limits.length > 0 && <LimitsList limits={load.limits} now={now} variant="settings" />}
    </SettingsGroup>
  );
}

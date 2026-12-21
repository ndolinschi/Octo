import type { Limit, Project, ProjectInput } from "@octo/agent-client";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useDelayedLoading, usePageVisible } from "../../lib/hooksMore";
import { budgetState, parseBudget } from "../../lib/modelsMore";
import { useAppBridge } from "../../state/app";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { Popover } from "../primitives/Popover";
import { Presence } from "../primitives/Presence";
import { SkeletonList } from "../primitives/Skeleton";
import { TextField } from "../primitives/TextField";
import { LimitsList } from "../shared/LimitsList";
import { LoadErrorRow, SaveStatus, SettingsGroup, SettingsRow } from "./parts";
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
 * 1. `UsageByProject` (one table: usage per project and, U4 (polish 2026-12), a Budget column whose cell opens an inline
 *    editor; it shares its all-time spend with the budget cells, and the budget note is its footer).
 * 2. `API rate limits` (shared `LimitsList` with humanized provider names, 4px meters, live countdowns, and Stale badges).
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
  // `null` while the records load: the table waits for them, so the quiet zero-usage rows never appear late (re-test 4).
  const projectsById = useMemo(() => (details.status === "loading" ? null : new Map(sortedProjects.map((p) => [p.id, p]))), [details.status, sortedProjects]);

  // Anchor `#row-budget` on the currently open project (else the first project) so search results, ProjectStatus, and
  // UsagePanel deep links scroll directly to its budget cell.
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
    // U4: "Set budget" / "Edit" (Usage tab, ProjectStatus) land on the open project's budget cell and open its editor;
    // the scroll comes first, so the popover is not closed by the anchor moving.
    let frame = 0;
    const id = window.setTimeout(() => {
      const cell = document.getElementById("row-budget");
      cell?.scrollIntoView({ block: "center" });
      frame = window.requestAnimationFrame(() => cell?.querySelector<HTMLElement>("button")?.click());
    }, 80);
    return () => {
      window.clearTimeout(id);
      window.cancelAnimationFrame(frame);
    };
  }, [below]);

  const renderBudget = useCallback((p: Project) => <BudgetCell project={p} usage={allTimeCost[p.id]} update={update} />, [allTimeCost, update]);

  const budgetFooter = details.status === "ready" && details.more > 0 ? `${BUDGET_FOOTER} ${details.more} older projects are not listed.` : BUDGET_FOOTER;

  return (
    <>
      <UsageByProject
        holdFooter={!below}
        onSettled={setUsageSettled}
        onAllTimeCost={handleAllTimeCost}
        projectsById={projectsById}
        renderBudget={renderBudget}
        budgetAnchorId={anchorProjectId}
        footer={<p>{budgetFooter}</p>}
      />
      {!below && slow && usageSettled && <SkeletonList count={2} size="lg" twoLine />}
      {/* B (b): the table and the row groups take the same column, so Usage has one left and one right edge. */}
      <div hidden={!below} className="flex flex-col gap-6">
        {details.status === "error" && (
          <SettingsGroup label="Project budgets">
            <LoadErrorRow what="projects" message={details.message} hint="Check that Octo's local service is running, then retry." onRetry={retry} />
          </SettingsGroup>
        )}
        <ApiLimitsGroup visible={below} onSettled={setLimitsSettled} />
      </div>
    </>
  );
}

/**
 * U4 (polish 2026-12): a project's Budget cell in the usage table: "$21.40 / $25.00" over a 4px meter (warn/err text when
 * near or over), or a quiet "Set budget". It opens a small editor: the same `$` field and `parseBudget` check as the old row,
 * Enter saves, Esc cancels, "Remove budget" when one is set; a failed save keeps the editor open with its error.
 */
function BudgetCell({ project: p, usage, update }: { project: Project; usage: number | null | undefined; update: Update }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const effectiveSpend = resolvedSpend(p.spent_usd, usage);
  const budget = budgetState(effectiveSpend ?? p.spent_usd, p.budget_usd);
  const budgetPct = budget ? Math.min(100, Math.round(budget.share * 100)) : 0;
  return (
    <>
      <Button
        ref={anchor}
        variant="quiet"
        size="xs"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={budget ? `Budget for ${p.name}: ${budget.text}. Edit` : `Set a budget for ${p.name}`}
        title={budget ? (budget.reached ? `Budget reached (${budget.text})` : `Budget: ${budget.text}`) : undefined}
        onClick={() => setOpen((v) => !v)}
        // The figures' right edge (and, stacked on a phone, their left edge) on the cell's text edge.
        className="-mx-2 h-auto min-h-ctl-xs flex-col items-stretch gap-0.5 py-1 tabular-nums @max-md/utable:mx-0 @max-md/utable:min-h-0 @max-md/utable:flex-row @max-md/utable:items-center @max-md/utable:gap-1 @max-md/utable:py-0"
      >
        {budget ? (
          <>
            <span
              className={cn(
                "block min-h-4 shrink-0 truncate text-right text-xs leading-4 @max-md/utable:text-left",
                budget.tone === "err" ? "text-err" : budget.tone === "warn" ? "text-warn" : "text-fg-2",
              )}
            >
              {budget.text}
            </span>
            <span
              role="meter"
              aria-hidden
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={budgetPct}
              className="hidden h-1 w-full overflow-hidden rounded-full bg-active @md/utable:block"
            >
              <span
                className={cn("block h-full min-w-0.5 rounded-full", budget.share >= 1 ? "bg-err" : budget.share >= 0.8 ? "bg-warn" : "bg-fg-2")}
                style={{ width: `${Math.min(100, budget.share * 100)}%` }}
              />
            </span>
          </>
        ) : (
          <span className="block min-h-4 shrink-0 truncate text-right text-xs leading-4 text-fg-3 @max-md/utable:text-left">Set</span>
        )}
      </Button>
      <Presence show={open} exitMs={0}>
        {open && <BudgetEditor project={p} usage={usage} update={update} anchor={anchor} onClose={() => setOpen(false)} />}
      </Presence>
    </>
  );
}

function BudgetEditor({
  project: p,
  usage,
  update,
  anchor,
  onClose,
}: {
  project: Project;
  usage: number | null | undefined;
  update: Update;
  anchor: RefObject<HTMLButtonElement | null>;
  onClose(): void;
}) {
  const [saved, run, clear] = useSave();
  const stored = p.budget_usd != null ? String(p.budget_usd) : "";
  const [value, setValue] = useState(stored);
  const id = useId();
  const parsed = parseBudget(value);
  const invalid = Number.isNaN(parsed);
  const hasBudget = p.budget_usd != null;

  const commit = () => {
    if (invalid) return;
    if (parsed === (p.budget_usd ?? null)) {
      onClose();
      return;
    }
    void run(() => update(p.id, { budget_usd: parsed })).then((ok) => ok && onClose());
  };
  const removeBudget = () => {
    clear();
    void run(() => update(p.id, { budget_usd: null })).then((ok) => ok && onClose());
  };

  return (
    <Popover
      anchor={anchor}
      label={`Budget for ${p.name}`}
      align="end"
      onClose={onClose}
      className="flex w-72 max-w-[calc(100vw-1rem)] flex-col gap-3 p-3 text-sm"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={id} className="truncate text-fg">
          Budget for {p.name}
        </label>
        <p className="text-xs text-fg-3 tabular-nums">{spendText(p.spent_usd, usage, stored)}</p>
      </div>
      <TextField
        size="sm"
        id={id}
        inputMode="decimal"
        value={value}
        leading="$"
        placeholder="No budget"
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          // B11: an edit takes back the last error, so it never sits beside a new validation error.
          clear();
          setValue(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
        }}
        className="tabular-nums"
      />
      {invalid && <Notice tone="error">A positive amount in USD, or empty for no budget.</Notice>}
      <SaveStatus state={saved} />
      <div className="flex items-center gap-2">
        {hasBudget && (
          <Button variant="danger" size="sm" className="-ml-2" onClick={removeBudget}>
            Remove budget
          </Button>
        )}
        <Button variant="quiet" size="sm" className="ml-auto" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={invalid} loading={saved.kind === "saving"} onClick={commit}>
          Save
        </Button>
      </div>
    </Popover>
  );
}
function ApiLimitsGroup({ visible, onSettled }: { visible: boolean; onSettled(settled: boolean): void }) {
  const bridge = useAppBridge();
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

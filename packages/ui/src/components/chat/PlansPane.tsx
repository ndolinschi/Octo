import type { Plan } from "@octo/agent-client";
import { Check, Copy, SquareArrowOutUpRight } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorCode, errorMessage, timeAgo } from "../../lib/format";
import { useLatest, useNow } from "../../lib/hooks";
import { planError } from "../../lib/modeLabels";
import { planTitle } from "../../lib/planTitle";
import { useApp } from "../../state/app";
import {
  dropPlansFromTurn,
  filterPlansBeforeTurn,
  getSessionPlansCache,
  planBelongsToSession,
  plansEqual,
  selectPlan,
  setPlanTabState,
  setSessionPlansCache,
  upsertPlan,
} from "../../state/planTabs";
import { useProject } from "../../state/project";
import { useSessionScope } from "../../state/session";
import { toolTab } from "../../state/workspace/layout";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { Glyph } from "../primitives/Glyph";
import { ListDetail } from "../primitives/ListDetail";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { Panel } from "../primitives/Panel";
import { StateGlyph } from "../primitives/StateGlyph";
import { PanelPurpose } from "../shared/PanelPurpose";
import { LazyMarkdown } from "./LazyMarkdown";

/** Skip redundant re-fetches when rapidly switching between recently loaded sessions (SSE keeps cached lists live). */
const PLANS_CACHE_FRESH_MS = 5_000;
const COPY_FEEDBACK_MS = 2_000;

type ScopeState = {
  scope: string;
  plans: readonly Plan[];
  loaded: boolean;
  loadError: string | null;
  selectedId: string | null;
  busyId: string | null;
  problem: string | null;
};

function initialScopeState(scope: string, cached: readonly Plan[] | undefined): ScopeState {
  return {
    scope,
    plans: cached ?? [],
    loaded: cached !== undefined,
    loadError: null,
    selectedId: null,
    busyId: null,
    problem: null,
  };
}

const PlanDetail = memo(function PlanDetail(props: {
  plan: Plan;
  busy: boolean;
  copied: boolean;
  running: boolean;
  problem: string | null;
  canOpenInTab: boolean;
  canFocusChat: boolean;
  onCopy(plan: Plan): void;
  onOpenInTab(plan: Plan): void;
  onFocusChat(): void;
  onApprove(plan: Plan): void;
}) {
  const { plan, busy, copied, running, problem, canOpenInTab, canFocusChat, onCopy, onOpenInTab, onFocusChat, onApprove } = props;
  const approved = plan.status === "approved";
  const shown = useMemo(() => planTitle(plan.text), [plan.text]);

  return (
    <div data-plan-detail={plan.status} className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {approved ? <Glyph icon={Check} size={14} className="shrink-0 text-ok" /> : <StateGlyph state="needs" />}
          <h2 className="min-w-0 truncate text-heading text-fg">{shown.title}</h2>
          <span className="shrink-0 text-xs text-fg-3">{approved ? "Approved" : "Approve it to start the work"}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button variant="quiet" size="sm" onClick={() => onCopy(plan)}>
            <Glyph icon={copied ? Check : Copy} size={14} />
            {copied ? "Copied" : "Copy"}
          </Button>
          {canOpenInTab && (
            <Button variant="quiet" size="sm" onClick={() => onOpenInTab(plan)}>
              <Glyph icon={SquareArrowOutUpRight} size={14} />
              Open in tab
            </Button>
          )}
          {!approved && (
            <>
              {canFocusChat && (
                <Button variant="quiet" size="sm" disabled={busy} onClick={onFocusChat}>
                  Back to chat
                </Button>
              )}
              <Button variant="primary" size="sm" disabled={busy || running} loading={busy} onClick={() => onApprove(plan)}>
                Approve and run
              </Button>
            </>
          )}
        </div>
      </header>
      {problem && (
        <div className="shrink-0 border-b border-line px-4 py-2">
          <Notice tone="error">{problem}</Notice>
        </div>
      )}
      {!approved && running && !problem && <div className="shrink-0 border-b border-line px-4 py-1.5 text-xs text-fg-3">Octo is still working.</div>}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <article className="mx-auto max-w-3xl px-6 py-6">
          <LazyMarkdown text={shown.body} className="octo-prose" />
        </article>
      </div>
    </div>
  );
});

/**
 * Per-chat Plans dock tool tab (`tool:plans`): lists every plan created in the currently focused chat session,
 * lets the user read each plan in full, copy it, open it in its own tab, or approve and run a pending plan.
 */
export function PlansPane() {
  const { bridge } = useApp();
  const { projectId, running, onEvent } = useProject();
  const scope = useSessionScope();
  const sessionId = scope?.sessionId ?? null;
  const ws = useOptionalWorkspace();
  const wsRef = useLatest(ws);

  const scopeKey = `${projectId}:${sessionId ?? ""}`;
  const cached = getSessionPlansCache(projectId, sessionId);
  const [state, setState] = useState<ScopeState>(() => initialScopeState(scopeKey, cached?.plans));
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Compute current scope's view during render so switching sessions never flashes stale plans or errors.
  const view = state.scope === scopeKey ? state : initialScopeState(scopeKey, cached?.plans);
  const { plans, loaded, loadError, selectedId, busyId, problem } = view;
  const loading = !loaded;

  const visible = ws ? ws.isVisible(toolTab("plans")) : true;
  const now = useNow(false, CLOCK_MINUTE_MS, !visible || plans.length <= 1);

  const scopeRef = useLatest(scopeKey);
  const busyIdRef = useLatest(busyId);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const eventSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const updateScope = useCallback(
    (targetScope: string, updater: (cur: ScopeState) => ScopeState) => {
      setState((prev) => {
        const base = prev.scope === targetScope ? prev : initialScopeState(targetScope, getSessionPlansCache(projectId, sessionId)?.plans);
        return updater(base);
      });
    },
    [projectId, sessionId],
  );

  const fetchPlans = useCallback(async (): Promise<readonly Plan[]> => {
    let raw: Plan[] = [];
    if (bridge.listPlans) {
      try {
        raw = await bridge.listPlans(projectId);
      } catch (e) {
        // Older harnesses without GET /plans fall back to GET /plans/latest.
        if (errorCode(e) === "not_found" && bridge.getLatestPlan) {
          const latest = await bridge.getLatestPlan(projectId);
          raw = latest ? [latest] : [];
        } else {
          throw e;
        }
      }
    } else if (bridge.getLatestPlan) {
      const latest = await bridge.getLatestPlan(projectId);
      if (latest) raw = [latest];
    }
    return setSessionPlansCache(projectId, sessionId, raw);
  }, [bridge, projectId, sessionId]);

  const refresh = useCallback(
    async (options: { force?: boolean } = {}): Promise<void> => {
      const reqScope = scopeKey;
      if (!options.force) {
        const hit = getSessionPlansCache(projectId, sessionId);
        if (hit && Date.now() - hit.fetchedAt < PLANS_CACHE_FRESH_MS) {
          updateScope(reqScope, (cur) =>
            cur.loaded && cur.loadError === null && plansEqual(cur.plans, hit.plans) ? cur : { ...cur, plans: hit.plans, loaded: true, loadError: null },
          );
          return;
        }
      }
      const reqId = (requestIdRef.current += 1);
      try {
        let list: readonly Plan[] = [];
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const startEventSeq = eventSeqRef.current;
          list = await fetchPlans();
          if (!mountedRef.current || scopeRef.current !== reqScope || requestIdRef.current !== reqId) return;
          // Re-fetch once if a live plan/rewind event landed mid-flight so the older snapshot cannot clobber it.
          if (eventSeqRef.current === startEventSeq) break;
        }
        updateScope(reqScope, (cur) =>
          cur.loaded && cur.loadError === null && plansEqual(cur.plans, list) ? cur : { ...cur, plans: list, loaded: true, loadError: null },
        );
      } catch (e) {
        if (!mountedRef.current || scopeRef.current !== reqScope || requestIdRef.current !== reqId) return;
        const msg = `Could not load plans: ${errorMessage(e).replace(/\.$/, "")}. Try again.`;
        updateScope(reqScope, (cur) => ({ ...cur, loaded: true, loadError: msg }));
      }
    },
    [fetchPlans, projectId, scopeKey, scopeRef, sessionId, updateScope],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    return onEvent((e) => {
      if (e.type === "plan.created") {
        setPlanTabState(projectId, e.plan, planTitle(e.plan.text).title);
        if (!planBelongsToSession(e.plan, sessionId)) return;
        eventSeqRef.current += 1;
        updateScope(scopeKey, (cur) => ({
          ...cur,
          plans: upsertPlan(cur.plans, e.plan),
          loaded: true,
          loadError: null,
          selectedId: e.plan.id,
          problem: null,
        }));
      } else if (e.type === "plan.approved") {
        setPlanTabState(projectId, e.plan, planTitle(e.plan.text).title);
        if (!planBelongsToSession(e.plan, sessionId)) return;
        eventSeqRef.current += 1;
        updateScope(scopeKey, (cur) => ({ ...cur, plans: upsertPlan(cur.plans, e.plan) }));
      } else if (e.type === "conversation.rewound") {
        dropPlansFromTurn(projectId, e.message_id, e.session_id ?? sessionId);
        eventSeqRef.current += 1;
        updateScope(scopeKey, (cur) => {
          const next = filterPlansBeforeTurn(cur.plans, e.message_id);
          return next === cur.plans ? cur : { ...cur, plans: next };
        });
      }
    });
  }, [onEvent, projectId, scopeKey, sessionId, updateScope]);

  const active = selectPlan(plans, selectedId);

  const handleSelect = useCallback(
    (id: string) => {
      updateScope(scopeKey, (cur) => (cur.selectedId === id ? cur : { ...cur, selectedId: id }));
    },
    [scopeKey, updateScope],
  );

  const handleApprove = useCallback(
    (plan: Plan) => {
      const approvePlan = bridge.approvePlan;
      if (!approvePlan || busyIdRef.current !== null) return;
      const reqScope = scopeKey;
      updateScope(reqScope, (cur) => ({ ...cur, busyId: plan.id, problem: null }));
      void (async () => {
        try {
          const result = await approvePlan(projectId, plan.id);
          setPlanTabState(projectId, result.plan, planTitle(result.plan.text).title);
          if (!mountedRef.current || scopeRef.current !== reqScope) return;
          updateScope(reqScope, (cur) => ({ ...cur, plans: upsertPlan(cur.plans, result.plan), busyId: null }));
        } catch (e) {
          const known = planError(errorCode(e));
          if (known?.refresh) {
            const fresh = await fetchPlans().catch(() => null);
            if (fresh && mountedRef.current && scopeRef.current === reqScope) {
              updateScope(reqScope, (cur) => ({ ...cur, plans: fresh }));
            }
          }
          if (!mountedRef.current || scopeRef.current !== reqScope) return;
          const text = known?.text ?? `Could not approve the plan: ${errorMessage(e).replace(/\.$/, "")}. Try again.`;
          updateScope(reqScope, (cur) => ({ ...cur, busyId: null, problem: text }));
        }
      })();
    },
    [bridge, busyIdRef, fetchPlans, projectId, scopeKey, scopeRef, updateScope],
  );

  const handleCopy = useCallback((plan: Plan) => {
    void navigator.clipboard
      .writeText(plan.text)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedId(plan.id);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedId((cur) => (cur === plan.id ? null : cur));
        }, COPY_FEEDBACK_MS);
      })
      .catch(() => {
        // Clipboard may be unavailable in restricted contexts; leave the Copy button ready to retry.
      });
  }, []);

  const handleOpenInTab = useCallback(
    (plan: Plan) => {
      setPlanTabState(projectId, plan, planTitle(plan.text).title);
      wsRef.current?.openPlan(plan.id);
    },
    [projectId, wsRef],
  );

  const handleFocusChat = useCallback(() => {
    wsRef.current?.focusChat();
  }, [wsRef]);

  const listEntries = useMemo(() => plans.map((p) => ({ plan: p, title: planTitle(p.text).title })), [plans]);

  const countLabel = !loading && plans.length > 0 ? `${plans.length} ${plans.length === 1 ? "plan" : "plans"}` : undefined;
  const hasWorkspace = ws !== null;

  const detailNode = active ? (
    <PlanDetail
      plan={active}
      busy={busyId === active.id}
      copied={copiedId === active.id}
      running={running}
      problem={problem}
      canOpenInTab={hasWorkspace}
      canFocusChat={hasWorkspace}
      onCopy={handleCopy}
      onOpenInTab={handleOpenInTab}
      onFocusChat={handleFocusChat}
      onApprove={handleApprove}
    />
  ) : null;

  const refreshNotice =
    loadError && plans.length > 0 ? (
      <Notice
        tone="error"
        action={
          <Button variant="quiet" size="sm" onClick={() => void refresh({ force: true })}>
            Try again
          </Button>
        }
      >
        {loadError}
      </Notice>
    ) : undefined;

  return (
    <Panel name="plans" title="Plans" lead={<PanelPurpose tool="plans" />} meta={countLabel} notice={refreshNotice}>
      {loading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-sm text-fg-3">Loading plans…</div>
      ) : plans.length === 0 && loadError ? (
        <EmptyState
          tone="err"
          title="Could not load plans"
          actions={
            <Button variant="quiet" size="sm" onClick={() => void refresh({ force: true })}>
              Try again
            </Button>
          }
        >
          {loadError}
        </EmptyState>
      ) : plans.length === 0 ? (
        <EmptyState
          title="No plans for this chat yet"
          actions={
            hasWorkspace ? (
              <Button variant="quiet" size="sm" onClick={handleFocusChat}>
                Back to chat
              </Button>
            ) : undefined
          }
        >
          Switch the composer to Plan mode to draft and review a plan before running it.
        </EmptyState>
      ) : plans.length === 1 ? (
        detailNode
      ) : (
        <ListDetail
          label="Plans for this chat"
          listLabel="Plans"
          selected={active?.id ?? null}
          onSelect={handleSelect}
          detailFills
          placeholder="Select a plan"
          list={(select) =>
            listEntries.map(({ plan: p, title }) => {
              const approved = p.status === "approved";
              const when = timeAgo(p.created_at, now);
              return (
                <ListRow
                  key={p.id}
                  role="listitem"
                  active={active?.id === p.id}
                  leading={approved ? <Glyph icon={Check} size={14} className="text-ok" /> : <StateGlyph state="needs" />}
                  title={title}
                  tip={title}
                  description={approved ? `Approved · ${when}` : `Pending · ${when}`}
                  onClick={() => select(p.id)}
                />
              );
            })
          }
          detail={detailNode}
        />
      )}
    </Panel>
  );
}

import type { Plan } from "@octo/agent-client";
import { useCallback, useEffect, useState } from "react";
import { errorCode, errorMessage } from "../../lib/format";
import { useCopy } from "../../lib/hooksMore";
import { planError } from "../../lib/modeLabels";
import { planTitle } from "../../lib/planTitle";
import type { PlanNextMode } from "../../lib/v7/approval";
import { useAppBridge } from "../../state/app";
import { dropPlansFromTurn, setPlanTabState, usePlanTab } from "../../state/planTabs";
import { useProject } from "../../state/project";
import { useSessionScope } from "../../state/session";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { PlanDetailView } from "./PlanDetailView";

/**
 * Full-height reading view for a plan opened in its own workspace tab (`plan:<id>`).
 * Lets the user read the entire plan beside the conversation before approving or revising it.
 */
export function PlanTab(props: { planId: string }) {
  const { planId } = props;
  const bridge = useAppBridge();
  const { projectId, project, running, onEvent, state } = useProject();
  const scope = useSessionScope();
  const ws = useOptionalWorkspace();
  const plan = usePlanTab(projectId, planId);
  const sessionId = plan?.session_id ?? scope?.sessionId ?? ws?.focusedSessionId ?? ws?.chatSessionId ?? state.sessions.defaultId ?? null;
  const [fetchedId, setFetchedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, copyText] = useCopy();
  const loading = !plan && fetchedId !== planId;

  const loadLatest = useCallback(async () => {
    const found: Plan[] = [];
    const listCandidates: Promise<Plan[]>[] = [];
    if (bridge.listPlans) listCandidates.push(bridge.listPlans(projectId).catch(() => []));
    if (sessionId && bridge.listSessionPlans) {
      listCandidates.push(bridge.listSessionPlans(projectId, sessionId).catch(() => []));
    }
    if (listCandidates.length > 0) {
      for (const batch of await Promise.all(listCandidates)) {
        found.push(...batch);
      }
    }
    if (!found.some((p) => p.id === planId)) {
      const candidates: Promise<Plan | null>[] = [];
      if (bridge.getLatestPlan) candidates.push(bridge.getLatestPlan(projectId).catch(() => null));
      if (sessionId && bridge.getSessionLatestPlan) {
        candidates.push(bridge.getSessionLatestPlan(projectId, sessionId).catch(() => null));
      }
      for (const p of await Promise.all(candidates)) {
        if (p) found.push(p);
      }
    }
    for (const p of found) {
      setPlanTabState(projectId, p, planTitle(p.text).title);
    }
  }, [bridge, planId, projectId, sessionId]);

  const hasPlan = Boolean(plan);
  useEffect(() => {
    if (hasPlan) return;
    let alive = true;
    void loadLatest().finally(() => {
      if (alive) setFetchedId(planId);
    });
    return () => {
      alive = false;
    };
  }, [hasPlan, loadLatest, planId]);

  useEffect(() => {
    return onEvent((e) => {
      if (e.type === "plan.created" || e.type === "plan.approved") {
        setPlanTabState(projectId, e.plan, planTitle(e.plan.text).title);
      }
      if (e.type === "conversation.rewound") {
        dropPlansFromTurn(projectId, e.message_id, e.session_id ?? sessionId);
      }
    });
  }, [onEvent, projectId, sessionId]);

  const approve = async (nextMode: PlanNextMode) => {
    if (!plan || !bridge.approvePlan || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await bridge.approvePlan(projectId, plan.id, { next_mode: nextMode });
      setPlanTabState(projectId, result.plan, planTitle(result.plan.text).title);
    } catch (e) {
      const known = planError(errorCode(e));
      if (known?.refresh) await loadLatest().catch(() => undefined);
      setProblem(known?.text ?? `Could not approve the plan: ${errorMessage(e).replace(/\.$/, "")}. Try again.`);
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <div className="flex h-full items-center justify-center px-6 text-sm text-fg-3">Loading plan…</div>;
  }

  if (!plan) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-fg-3">
        <p>This plan is no longer available.</p>
        {ws && (
          <Button variant="quiet" size="sm" onClick={() => ws.focusChat()}>
            Back to chat
          </Button>
        )}
      </div>
    );
  }

  return (
    <PlanDetailView
      plan={plan}
      surface="tab"
      busy={busy}
      copied={copied}
      running={running}
      problem={problem}
      access={project?.access}
      onCopy={(p) => copyText(p.text)}
      onFocusChat={ws ? () => ws.focusChat() : undefined}
      onApprove={(_p, nextMode) => void approve(nextMode)}
    />
  );
}

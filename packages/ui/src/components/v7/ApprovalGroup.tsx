import { useCallback, useRef, useState } from "react";
import type { Approval, ApprovalAnswer } from "@octo/agent-client";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { mayGrantBeyondOnce } from "../../lib/remoteDevice";
import { APPROVAL_TIMEOUT_MS, answerFor, approvalDeadline, type Resolution } from "../../lib/v7/approval";
import { Button } from "../primitives/Button";
import { ApprovalCard, Countdown, useApprovalLeft, type ApprovalCardProps } from "./ApprovalCard";
import { RequestCard } from "../shared/RequestCard";
import { useHost } from "../../state/host";

/** The agents that ask, by label, each once and in the order they first asked. */
export function askingAgents(approvals: readonly Approval[]): string[] {
  return [...new Set(approvals.map((a) => a.agent_label))];
}

/**
 * "3 approvals" · "Researcher, Tester": several approvals waiting at once are one card with one "Allow all for this request".
 * The dim line says who asks (by label, never id); each row names its agent too when more than one asks.
 */
export function ApprovalGroup(props: {
  approvals: Approval[];
  formatAgentLabel?: (label: string) => string;
  timeoutMs?: number | undefined;
  memoryMode?: ApprovalCardProps["memoryMode"];
  onSetAutoMemory?: ApprovalCardProps["onSetAutoMemory"];
  onResolve: ApprovalCardProps["onResolve"];
  onResolved: ApprovalCardProps["onResolved"];
  onOpenAgent?: ApprovalCardProps["onOpenAgent"];
}) {
  const { approvals, formatAgentLabel } = props;
  const labelOf = (a: Approval) => (formatAgentLabel ? formatAgentLabel(a.agent_label) : a.agent_label);
  const agents = formatAgentLabel ? [...new Set(approvals.map(labelOf))] : askingAgents(approvals);
  const [busy, setBusy] = useState(false);
  const inFlightRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // A paired phone answers each request once (the harness refuses allow_all_for_turn from a device).
  const allowAllOffered = mayGrantBeyondOnce(useHost().remoteDevice);
  // Rows whose "Always allow" panel is open: while one is, its save is the one primary button and "Allow all" is secondary.
  const [alwaysOpen, setAlwaysOpen] = useState<ReadonlySet<string>>(new Set());
  const onAlwaysOpen = useCallback(
    (id: string, open: boolean) =>
      setAlwaysOpen((prev) => {
        if (prev.has(id) === open) return prev;
        const next = new Set(prev);
        if (open) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  // The group's countdown is the one that runs out first.
  const timeout = props.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  let first: Approval | undefined;
  let firstDeadline = Infinity;
  for (const a of approvals) {
    const d = approvalDeadline(a.created_at, timeout) ?? Infinity;
    if (first === undefined || d < firstDeadline) {
      first = a;
      firstDeadline = d;
    }
  }
  const left = useApprovalLeft(first?.created_at ?? null, props.timeoutMs, true);

  const allowAll = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setBusy(true);
    setError(null);
    // Every request waiting here, and every further one of the same turn (any agent, any kind): what the label says.
    const answer: ApprovalAnswer = answerFor("allow_all_for_turn");
    const resolution: Resolution = { decision: "allow_all_for_turn", by: "you" };
    const failed: string[] = [];
    try {
      for (const a of approvals) {
        try {
          await props.onResolve(a.id, answer);
          props.onResolved(a.id, resolution);
        } catch (e) {
          failed.push(errorMessage(e));
        }
      }
      if (failed.length) setError(`${failed.length} of ${approvals.length} did not go through: ${failed[0]}. Answer them one by one.`);
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  };

  return (
    <RequestCard
      data-v7-approval-group=""
      title={`${approvals.length} approvals`}
      asks={agents.join(", ")}
      meta={left !== null ? <Countdown left={left} /> : undefined}
      primary={
        allowAllOffered && (
          <Button
            variant={alwaysOpen.size > 0 ? "secondary" : "primary"}
            size="sm"
            loading={busy}
            disabled={busy}
            title="Allows these and every further request until this request finishes, from any agent; the next request asks again."
            className="max-w-full min-w-0"
            onClick={() => void allowAll()}
          >
            <span className="min-w-0 truncate">Allow all for this request</span>
          </Button>
        )
      }
      error={error}
    >
      <div className={cn("-mx-card -mt-card flex flex-col divide-y divide-line", !allowAllOffered && !error && "-mb-card")}>
        {approvals.map((a) => (
          <ApprovalCard
            key={a.id}
            compact
            showAgent={agents.length > 1}
            approval={a}
            agentLabel={labelOf(a)}
            resolution={null}
            {...(props.timeoutMs !== undefined ? { timeoutMs: props.timeoutMs } : {})}
            {...(props.memoryMode !== undefined ? { memoryMode: props.memoryMode } : {})}
            {...(props.onSetAutoMemory ? { onSetAutoMemory: props.onSetAutoMemory } : {})}
            onResolve={props.onResolve}
            onResolved={props.onResolved}
            onAlwaysOpen={onAlwaysOpen}
            {...(props.onOpenAgent ? { onOpenAgent: props.onOpenAgent } : {})}
          />
        ))}
      </div>
    </RequestCard>
  );
}

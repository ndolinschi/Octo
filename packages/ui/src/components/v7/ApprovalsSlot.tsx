import { useCallback, useEffect, useRef, useState } from "react";
import type { AnsweredInput, Approval, ApprovalAnswer, AutoMemoryMode, Bridge, InputAnswer, InputRequest } from "@octo/agent-client";
import { useLatest } from "../../lib/hooks";
import { agentDisplayName } from "../../lib/orchestratorMore";
import {
  approvalDeadline,
  approvalItems,
  pruneCompleted,
  resolutionCause,
  shouldPruneCompleted,
  type ApprovalItem,
  type Resolution,
} from "../../lib/v7/approval";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";
import { useSessionScope } from "../../state/session";
import { ApprovalCard } from "./ApprovalCard";
import { ApprovalGroup } from "./ApprovalGroup";
import { InputFormCard } from "./InputFormCard";
import { useV7Events } from "./useV7Events";

type Segment = { kind: "group"; items: Approval[] } | { kind: "one"; item: ApprovalItem };

/** Two or more pending approvals in a row are one group (decision 91c); resolved ones stay single lines. */
function segments(items: readonly ApprovalItem[]): Segment[] {
  const out: Segment[] = [];
  let run: ApprovalItem[] = [];
  const flush = () => {
    if (run.length >= 2) out.push({ kind: "group", items: run.map((i) => i.approval) });
    else for (const item of run) out.push({ kind: "one", item });
    run = [];
  };
  for (const item of items) {
    if (item.resolution === null && item.approval.kind !== "memory") run.push(item);
    else {
      flush();
      out.push({ kind: "one", item });
    }
  }
  flush();
  return out;
}

/**
 * `synced`: bumped by every re-read after a reconnect; the lists load again (what the stream missed). `initial`: what the
 * project state already holds (its last read and events), so the cards paint with the transcript (decision 99).
 */
type Ids<T> = { projectId: string; bridge: Bridge; synced: number; initial: readonly T[]; orchestratorId: string | undefined };

function mergeSeen<T extends { id: string }>(prev: T[], incoming: readonly T[]): T[] {
  if (incoming.length === 0) return prev;
  const seen = new Set(prev.map((x) => x.id));
  let added: T[] | null = null;
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    added ??= [...prev];
    added.push(item);
  }
  return added ?? prev;
}

/** Approvals seen this turn and how each ended; cards collapse to one line during the turn and clear when a new turn starts. */
function useApprovals({ projectId, bridge, synced, initial, orchestratorId }: Ids<Approval>) {
  const [seen, setSeen] = useState<Approval[]>(() => [...initial]);
  const [resolved, setResolved] = useState<Record<string, Resolution>>({});
  const seenRef = useLatest(seen);
  const resolvedRef = useLatest(resolved);
  const local = useRef<Record<string, Resolution>>({});
  const lastSynced = useRef(synced > 0 ? synced : 0);

  useEffect(() => {
    if (synced > 0 && synced === lastSynced.current) return;
    lastSynced.current = synced;
    let alive = true;
    void bridge.listApprovals?.(projectId).then(
      (list) => {
        if (!alive) return;
        const liveIds = new Set(list.map((x) => x.id));
        const now = Date.now();
        const missing = seenRef.current.filter((x) => !liveIds.has(x.id) && !resolvedRef.current[x.id]);
        if (missing.length > 0) {
          setResolved((r) => {
            let next: Record<string, Resolution> | null = null;
            for (const a of missing) {
              if (r[a.id]) continue;
              const cause = resolutionCause("deny", {
                local: local.current[a.id],
                now,
                deadline: approvalDeadline(a.created_at),
                turnStopped: false,
              });
              next ??= { ...r };
              next[a.id] = cause;
            }
            return next ?? r;
          });
        }
        setSeen((s) => mergeSeen(s, list));
      },
      // Not loaded: new requests still arrive as events; a reload of the window lists the open ones again.
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [bridge, projectId, synced, seenRef, resolvedRef]);

  useV7Events((e) => {
    if (shouldPruneCompleted(e, orchestratorId)) {
      const done = resolvedRef.current;
      if (Object.keys(done).length > 0) {
        setSeen((s) => pruneCompleted(s, done));
        setResolved({});
        local.current = {};
      }
      return;
    }
    if (e.type === "approval.requested") setSeen((s) => mergeSeen(s, [e.approval]));
    if (e.type === "approval.resolved") {
      const a = seenRef.current.find((x) => x.id === e.id);
      const cause = resolutionCause(e.decision, {
        local: local.current[e.id],
        now: Date.now(),
        deadline: a ? approvalDeadline(a.created_at) : null,
        turnStopped: false,
      });
      setResolved((r) => (r[e.id] ? r : { ...r, [e.id]: cause }));
    }
  });

  const markResolved = useCallback((id: string, r: Resolution) => {
    local.current[id] = r;
    setResolved((all) => ({ ...all, [id]: r }));
  }, []);
  const pending = seen.filter((a) => !resolved[a.id]);
  return { items: approvalItems(pending, seen, resolved), markResolved };
}

/** Forms (`request_input`) seen this turn and their answers (names only; secret values never pass through here). */
function useForms({ projectId, bridge, synced, initial, orchestratorId }: Ids<InputRequest>) {
  const [seen, setSeen] = useState<InputRequest[]>(() => [...initial]);
  const [answered, setAnswered] = useState<Record<string, AnsweredInput>>({});
  const seenRef = useLatest(seen);
  const answeredRef = useLatest(answered);
  const lastSynced = useRef(synced > 0 ? synced : 0);

  useEffect(() => {
    if (synced > 0 && synced === lastSynced.current) return;
    lastSynced.current = synced;
    let alive = true;
    void bridge.listInputs?.(projectId).then(
      (list) => {
        if (!alive) return;
        const liveIds = new Set(list.map((x) => x.id));
        const missing = seenRef.current.filter((x) => !liveIds.has(x.id) && !answeredRef.current[x.id]);
        if (missing.length > 0) {
          setAnswered((a) => {
            let next: Record<string, AnsweredInput> | null = null;
            for (const req of missing) {
              if (a[req.id]) continue;
              next ??= { ...a };
              next[req.id] = { status: "cancelled", provided: [], values: {} };
            }
            return next ?? a;
          });
        }
        setSeen((s) => mergeSeen(s, list));
      },
      // Not loaded: new forms still arrive as events.
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [bridge, projectId, synced, seenRef, answeredRef]);

  useV7Events((e) => {
    if (shouldPruneCompleted(e, orchestratorId)) {
      const done = answeredRef.current;
      if (Object.keys(done).length > 0) {
        setSeen((s) => pruneCompleted(s, done));
        setAnswered({});
      }
      return;
    }
    if (e.type === "input.requested") setSeen((s) => mergeSeen(s, [e.input]));
    if (e.type === "input.resolved") setAnswered((a) => ({ ...a, [e.id]: { status: e.status, provided: e.provided, values: e.values } }));
  });

  const markAnswered = useCallback((id: string, a: AnsweredInput) => setAnswered((all) => ({ ...all, [id]: a })), []);
  return { forms: seen, answered, markAnswered };
}

export type ApprovalsSlotProps = {
  /** Opens the requesting agent's tab; the role in the card header becomes a link. */
  onOpenAgent?(agentId: string): void;
};

/**
 * Transcript slot (v7 §3, decision 43): the approval cards and the input forms of the open project, loaded from
 * `listApprovals` / `listInputs` and kept current by events. Renders nothing when the bridge lacks those methods or
 * nothing was asked. Mount at the end of the orchestrator's transcript.
 */
export function ApprovalsSlot(props: ApprovalsSlotProps) {
  const bridge = useAppBridge();
  const { projectId } = useProject();
  const scope = useSessionScope();
  if (!bridge.resolveApproval || !bridge.submitInput) return null;
  return <Live key={`${projectId}:${scope?.sessionId ?? ""}`} {...props} />;
}

function Live({ onOpenAgent }: ApprovalsSlotProps) {
  const bridge = useAppBridge();
  const { projectId, project, synced, update, state } = useProject();
  const name = useCallback((label: string) => agentDisplayName(label, project?.name), [project?.name]);
  const orchestratorId = project?.orchestrator_agent_id;
  const approvals = useApprovals({ projectId, bridge, synced, initial: state.approvals, orchestratorId });
  const forms = useForms({ projectId, bridge, synced, initial: state.inputs, orchestratorId });
  const resolve = useCallback(
    (id: string, answer: ApprovalAnswer) => bridge.resolveApproval?.(projectId, id, answer) ?? Promise.resolve(),
    [bridge, projectId],
  );
  const setAutoMemory = useCallback(
    async (mode: AutoMemoryMode) => {
      await update({ memory: { auto_memory: mode } });
    },
    [update],
  );
  const memoryMode = project?.memory?.auto_memory ?? "off";
  const submit = useCallback((id: string, answer: InputAnswer) => bridge.submitInput?.(projectId, id, answer) ?? Promise.resolve(), [bridge, projectId]);
  const replace = bridge.putSecret ? (name: string, value: string) => bridge.putSecret?.(projectId, name, value) ?? Promise.resolve() : undefined;
  if (!approvals.items.length && !forms.forms.length) return null;
  let newest: string | undefined;
  for (let i = approvals.items.length - 1; i >= 0; i--) {
    const item = approvals.items[i];
    if (item && item.resolution === null) {
      newest = item.approval.id;
      break;
    }
  }
  return (
    // 7a: the cards' frames span the column's whole edge (the user bubble's and the composer's), so their glyph sits at 0.
    <div className="-mx-3 mt-4 flex flex-col gap-4" data-v7-slot="approvals">
      {segments(approvals.items).map((seg) =>
        seg.kind === "group" ? (
          <ApprovalGroup
            key={seg.items[0]?.id}
            approvals={seg.items}
            formatAgentLabel={name}
            memoryMode={memoryMode}
            onSetAutoMemory={setAutoMemory}
            onResolve={resolve}
            onResolved={approvals.markResolved}
            {...(onOpenAgent ? { onOpenAgent } : {})}
          />
        ) : (
          <ApprovalCard
            key={seg.item.approval.id}
            approval={seg.item.approval}
            agentLabel={name(seg.item.approval.agent_label)}
            resolution={seg.item.resolution}
            focusOnArrival={seg.item.approval.id === newest}
            memoryMode={memoryMode}
            onSetAutoMemory={setAutoMemory}
            onResolve={resolve}
            onResolved={approvals.markResolved}
            {...(onOpenAgent ? { onOpenAgent } : {})}
          />
        ),
      )}
      {forms.forms.map((request) => (
        <InputFormCard
          key={request.id}
          request={request}
          agentLabel={name(request.agent_label)}
          answered={forms.answered[request.id] ?? null}
          onSubmit={submit}
          onAnswered={forms.markAnswered}
          {...(replace ? { onReplaceSecret: replace } : {})}
        />
      ))}
    </div>
  );
}

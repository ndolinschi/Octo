import type { ProjectSession } from "@octo/agent-client";
import { deviceMayWorkspace } from "../../lib/remoteDevice";
import { useHost } from "../../state/host";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { useHistoryLayer } from "../../lib/historyLayer";
import { usePhone } from "../../lib/phone";
import { useNow } from "../../lib/hooks";
import { FILTERS, filterCounts, parentOf, toggleOpen, visibleNodes, type SessionFilter } from "../../lib/sessions/model";
import { useAppBridge } from "../../state/app";
import { toolTab } from "../../state/workspace/layout";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { useProject } from "../../state/project";
import { onSessionRequest, peekQueuedSession, takeQueuedSession } from "../../state/workspace/sessionsStart";
import { Button } from "../primitives/Button";
import { FilterTabs, type Filter } from "../primitives/FilterTabs";
import { ListDetail } from "../primitives/ListDetail";
import { Notice } from "../primitives/Notice";
import { Panel, PanelEmpty, PanelFilters } from "../primitives/Panel";
import { PanelPurpose } from "../shared/PanelPurpose";
import type { TranscriptSlot } from "./parts";
import { DeleteSessionDialog } from "./DeleteSessionDialog";
import { NewSessionButton } from "./NewSessionButton";
import { SessionDetail } from "./SessionDetail";
import { SessionRows } from "./SessionRows";
import { useSessionActions } from "./useSessionActions";

const MoveToWorktreeDialog = lazy(() => import("../shared/MoveToWorktreeDialog").then((m) => ({ default: m.MoveToWorktreeDialog })));

/**
 * The Sessions tab (project sessions, decision 5; Memory's sibling): main sessions newest first, each opening to the agent
 * sessions it started, filters All · Working · Mine · Agents · Archived, "New session" first in the list header, and the
 * chosen session's conversation beside the list (one column when narrow). `renderTranscript` is the project chat's
 * transcript, handed in by the dock.
 */
export function SessionsTab(props: { renderTranscript: TranscriptSlot; onOpenInTab?: ((id: string) => void) | undefined }) {
  const bridge = useAppBridge();
  const { state, project, projectId, applySession } = useProject();
  const list = state.sessions.list;
  const actions = useSessionActions();
  const ws = useOptionalWorkspace();
  const counts = useMemo(() => filterCounts(list), [list]);
  const visible = ws ? ws.isVisible(toolTab("sessions")) : true;
  const anyRunningAgent = useMemo(() => counts.working > 0 && Object.values(state.agents).some((a) => a.status === "running"), [counts.working, state.agents]);
  const now = useNow(anyRunningAgent, anyRunningAgent ? 1000 : CLOCK_MINUTE_MS, !visible);
  const [asked] = useState(() => peekQueuedSession(projectId));
  // The request is now this tab's: clear it (also what a tab that mounts again must not see).
  useEffect(() => {
    takeQueuedSession(projectId);
  }, [projectId]);
  const startAt = asked?.sessionId ? list.find((s) => s.id === asked.sessionId) : undefined;
  const [selected, setSelected] = useState<string | null>(asked?.sessionId || null);
  const [filter, setFilter] = useState<SessionFilter>(asked?.filter ?? (startAt?.archived ? "archived" : "all"));
  // "Agents of <session>": the agent chips and delegation rows ask for the agent sessions of one main session.
  const [agentsOf, setAgentsOf] = useState<string | null>(asked?.filter === "agents" ? (asked.agentsOf ?? null) : null);
  const [deleting, setDeleting] = useState<ProjectSession | null>(null);
  const [moving, setMoving] = useState<ProjectSession | null>(null);
  const [open, setOpen] = useState<string | null>(startAt?.kind === "agent" ? (startAt.parent_session_id ?? null) : (startAt?.id ?? null));
  // A request made while the tab is already mounted: select that session (an agent's main session opens with it).
  useEffect(
    () =>
      onSessionRequest(() => {
        const req = takeQueuedSession(projectId);
        if (req === null) return;
        const s = req.sessionId ? list.find((x) => x.id === req.sessionId) : undefined;
        setSelected(req.sessionId || null);
        setOpen(s?.kind === "agent" ? (s.parent_session_id ?? null) : (s?.id ?? null));
        setFilter(req.filter ?? (s?.archived ? "archived" : "all"));
        setAgentsOf(req.filter === "agents" ? (req.agentsOf ?? null) : null);
      }),
    [projectId, list],
  );

  const nodes = useMemo(() => visibleNodes(list, filter, filter === "agents" ? agentsOf : null), [list, filter, agentsOf]);
  const picked = useMemo(() => {
    if (selected === null) return null;
    for (const n of nodes) {
      if (n.session.id === selected) return n.session;
      const child = n.children.find((c) => c.id === selected);
      if (child) return child;
    }
    return null;
  }, [nodes, selected]);
  const shown = nodes.length === 0 ? null : (picked ?? nodes.find((n) => n.session.current)?.session ?? nodes[0]?.session ?? null);
  // Direction 7: on the phone a chosen session is a screen of its own over the list, so Back returns to the list.
  useHistoryLayer(usePhone() && picked !== null, () => setSelected(null));

  // Counts only where they answer a question (what works now, what is archived): five counts do not fit the list column.
  const options = useMemo<Filter<SessionFilter>[]>(
    () =>
      FILTERS.map((f) => ({
        id: f.id,
        label: f.label,
        title: f.title,
        ...((f.id === "working" || f.id === "agents" || f.id === "archived") && counts[f.id] > 0 ? { count: counts[f.id] } : {}),
      })),
    [counts],
  );
  const onToggle = useCallback((s: ProjectSession) => setOpen((cur) => toggleOpen(cur, s.id)), []);
  const { archive, clear } = actions;
  const locked = !deviceMayWorkspace(useHost().remoteDevice);
  const rowMenu = useMemo(
    () => ({
      list,
      locked,
      onResume: (s: ProjectSession) => (ws ? ws.showSession(s.id) : undefined),
      ...(bridge.moveSessionToWorktree ? { onMoveToWorktree: (s: ProjectSession) => setMoving(s) } : {}),
      onArchive: (s: ProjectSession, archived: boolean) => void archive(s.id, archived),
      onDelete: (s: ProjectSession) => {
        clear();
        setDeleting(s);
      },
    }),
    [list, locked, ws, bridge.moveSessionToWorktree, archive, clear],
  );

  if (!bridge.listSessions) {
    return (
      <Panel name="sessions" title="Sessions" lead={<PanelPurpose tool="sessions" />}>
        <PanelEmpty title="This version of Octo's local service has no sessions">Update it to see the project's sessions here.</PanelEmpty>
      </Panel>
    );
  }
  return (
    <div data-sessions className="h-full min-h-0">
      <Panel
        name="sessions"
        title="Sessions"
        lead={<PanelPurpose tool="sessions" />}
        notice={actions.error ? <Notice tone="error">{actions.error}</Notice> : undefined}
        actions={
          <NewSessionButton
            loading={actions.busy === "create"}
            memoryBlocked={project?.memory?.auto_memory === "blocked"}
            onCreate={() => {
              void actions.create().then((created) => {
                // Decision 96: "New session" makes and opens a session in its own tab; the default stays where it is.
                if (created) ws?.openSession(created.id);
                if (!created) return;
                setSelected(created.id);
                setFilter("all");
                setOpen(created.id);
              });
            }}
          />
        }
      >
        {counts.all === 0 && counts.archived === 0 && counts.agents === 0 ? (
          <PanelEmpty
            title="No sessions yet"
            actions={
              <NewSessionButton
                loading={actions.busy === "create"}
                memoryBlocked={project?.memory?.auto_memory === "blocked"}
                onCreate={() => {
                  void actions.create().then((created) => {
                    if (created) ws?.openSession(created.id);
                    if (!created) return;
                    setSelected(created.id);
                    setFilter("all");
                    setOpen(created.id);
                  });
                }}
              />
            }
          >
            Your first request starts a session. New session starts another.
          </PanelEmpty>
        ) : (
          <ListDetail
            label="Sessions"
            listLabel="Sessions"
            shellBack
            listSemantics="own"
            detailClassName="px-pane"
            placeholder="Choose a session to read its conversation."
            selected={picked?.id ?? null}
            onSelect={(id) => setSelected(id)}
            listHeader={
              <div className="shrink-0">
                <PanelFilters>
                  <FilterTabs<SessionFilter>
                    bare
                    label="Filter sessions"
                    options={options}
                    value={filter}
                    onChange={(next) => {
                      setFilter(next);
                      setAgentsOf(null);
                    }}
                  />
                </PanelFilters>
                {filter === "agents" && agentsOf !== null && (
                  <div className="flex h-ctl-sm items-center gap-2 px-4 text-xs text-fg-3">
                    <span className="min-w-0 truncate">Agents of {list.find((s) => s.id === agentsOf)?.title ?? "this session"}</span>
                    <Button variant="link" size="xs" className="shrink-0" onClick={() => setAgentsOf(null)}>
                      All agents
                    </Button>
                  </div>
                )}
              </div>
            }
            list={(select) =>
              nodes.length === 0 ? (
                <PanelEmpty>{emptyText(filter)}</PanelEmpty>
              ) : (
                <SessionRows
                  nodes={nodes}
                  selected={shown?.id ?? null}
                  open={open}
                  openAll={filter === "working"}
                  now={now}
                  onToggle={onToggle}
                  menu={rowMenu}
                  onChoose={(s) => {
                    select(s.id);
                    setSelected(s.id);
                    if (s.kind === "agent") setOpen(parentOf(list, s)?.id ?? null);
                    else if (s.children > 0) setOpen((cur) => toggleOpen(cur, s.id));
                  }}
                />
              )
            }
            detail={
              shown ? (
                <SessionDetail
                  key={shown.id}
                  session={shown}
                  list={list}
                  now={now}
                  renderTranscript={props.renderTranscript}
                  onSelect={(id) => {
                    setSelected(id);
                    setOpen(id);
                  }}
                  onOpenAgent={(agentId) => {
                    const agent = list.find((x) => x.agent_id === agentId);
                    if (!agent) return;
                    setSelected(agent.id);
                    setOpen(agent.parent_session_id ?? null);
                  }}
                  onOpenInTab={props.onOpenInTab}
                  onGone={() => setSelected(null)}
                />
              ) : null
            }
          />
        )}
      </Panel>
      {deleting && (
        <DeleteSessionDialog
          session={deleting}
          actions={actions}
          onClose={() => setDeleting(null)}
          onDeleted={() => setSelected((cur) => (cur === deleting.id ? null : cur))}
        />
      )}
      <Suspense fallback={null}>
        {moving && (
          <MoveToWorktreeDialog
            projectId={projectId}
            session={moving}
            onClose={() => setMoving(null)}
            onMoved={(res) => applySession({ kind: "upsert", session: res.session })}
          />
        )}
      </Suspense>
    </div>
  );
}

function emptyText(filter: SessionFilter): string {
  switch (filter) {
    case "working":
      return "Nothing is working right now.";
    case "agents":
      return "No agents are running right now.";
    case "archived":
      return "No archived sessions. Archive one from its menu to keep the list short.";
    default:
      return "No sessions here.";
  }
}

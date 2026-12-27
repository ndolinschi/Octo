import type { GlobalSession, ProjectSummary } from "@octo/agent-client";
import { Plus } from "lucide-react";
import { lazy, Suspense, useMemo, useRef, useState, type MouseEvent } from "react";
import { cn } from "../../lib/cn";
import { focusSoon, visibleComposer } from "../../lib/focus";
import { useRowKeys } from "../../lib/hooksMore";
import { useRovingRows } from "../../lib/rovingRows";
import { readable } from "../../lib/errors/plain";
import type { OrchestratorState } from "../../lib/orchestrator";
import { agentStack, projectWhen, stateLine } from "../../lib/orchestratorMore";
import { sessionAgentName } from "../../lib/sessionAgent";
import { navigate, navigateToBot } from "../../lib/route";
import { computerNameForProject, sessionItemKey } from "../../lib/sessions/computers";
import { createAndOpenSession } from "../../lib/sessions/createSession";
import { TRIAGE_LABEL, TRIAGE_ORDER, triageGroups, type Triage } from "../../lib/triage";
import { useActivity } from "../../state/activity";
import { useApp } from "../../state/app";
import type { BotTabEntry } from "../../state/botTabs";
import { useHost } from "../../state/host";
import { useAcpNames } from "../../state/models";
import { isPending } from "../../state/orchestrators";
import type { Reply } from "../../state/requests";
import { Card } from "../primitives/Card";
import { Button } from "../primitives/Button";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Skeleton, SkeletonList } from "../primitives/Skeleton";
import { OrchestratorGlyph } from "../primitives/statusMore";
import { StateGlyph } from "../primitives/StateGlyph";
import { sessionGlyph, sessionMeta, sessionTitle } from "../../lib/sessions/tree";
import { sessionStateWord } from "../../lib/sessions/model";
import { STILL } from "./still";
import type { useOverview } from "./useOverview";

const Menu = lazy(() => import("../primitives/Menu").then((m) => ({ default: m.Menu })));
const DeleteProjectDialog = lazy(() => import("../shared/DeleteProjectDialog").then((m) => ({ default: m.DeleteProjectDialog })));

/**
 * Rows in the grouped list before "N more projects" (Home fits 1440×900 with the triage row). B55: "Needs you" and "Working" are
 * never cut (their tiles' counts must match the rows); the limit applies to the groups after them.
 */
const PROJECT_ROWS = 4;
const NEVER_CUT: readonly Triage[] = ["needs", "working"];

function secondLine(state: OrchestratorState, reply: Reply | null | undefined, loaded: boolean): string {
  if (state.kind === "working") return state.agents.length ? agentStack(state.agents.map((a) => a.role)) : "Thinking";
  if (state.kind === "needs" && !state.waiting) return state.error ? readable(state.error) : "The last request failed";
  if (reply) return reply.text;
  return loaded || state.kind === "new" ? "No requests yet" : "";
}

type Item = { project: ProjectSummary; state: OrchestratorState; triage: Triage };
/** Decision 96: a session in Home's needs-you, working or ready-to-review group. */
export type SessionItem = { session: GlobalSession; triage: Triage };

/** The grouped project list (decision 26): needs you, working, ready to review, idle; rows are `ListRow`s on the shared scale. */
export function Projects({
  items,
  sessions = null,
  bots,
  data,
  now,
  filter,
  onNewProject,
}: {
  items: Item[];
  /** With parallel sessions: the session rows of the groups before Idle (Idle lists `items`). */
  sessions?: readonly SessionItem[] | null;
  /** Bots that need the person: rows of "Needs you". */
  bots: readonly BotTabEntry[];
  data: ReturnType<typeof useOverview>;
  now: number;
  filter: Triage | null;
  onNewProject(): void;
}) {
  const { health, bridge } = useApp();
  const device = useHost().remoteDevice !== undefined;
  const activity = useActivity();
  const list = useRef<HTMLDivElement>(null);
  useRowKeys(list);
  // 11g: the list is one Tab stop; ↑/↓/Home/End move between its rows.
  useRovingRows(list);
  // B55: "N more projects" shows the whole list here (it opened the palette, which lists six), and "Show fewer" folds it again.
  const [all, setAll] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [menu, setMenu] = useState<{ project: ProjectSummary; x: number; y: number } | null>(null);
  const [deletingProject, setDeletingProject] = useState<ProjectSummary | null>(null);
  // Grouped by state in triage order, most recent first within a group (decision 26); a tile shows its group whole.
  const groups = useMemo(() => {
    const by = triageGroups(items.map((x) => ({ project: x.project, triage: x.triage })));
    const stateOf = new Map(items.map((x) => [x.project.id, x.state]));
    const limit = filter || all ? Infinity : PROJECT_ROWS;
    const out: { triage: Triage; rows: { p: ProjectSummary; s: OrchestratorState }[]; sessions: GlobalSession[] }[] = [];
    let used = 0;
    for (const t of TRIAGE_ORDER) {
      if (filter && t !== filter) continue;
      const own = (sessions ?? []).filter((x) => x.triage === t).map((x) => x.session);
      const rows = NEVER_CUT.includes(t) ? by[t] : by[t].slice(0, Math.max(0, limit - used));
      const cutSessions = NEVER_CUT.includes(t) ? own : own.slice(0, Math.max(0, limit - used));
      used += rows.length + cutSessions.length;
      if (rows.length || cutSessions.length || (t === "needs" && bots.length))
        out.push({ triage: t, sessions: cutSessions, rows: rows.map((p) => ({ p, s: stateOf.get(p.id) ?? ({ kind: "idle", at: p.updated_at } as const) })) });
    }
    return out;
  }, [items, sessions, bots, filter, all]);
  const shownRows = groups.reduce((n, g) => n + g.rows.length, 0);
  const shownSessions = groups.reduce((n, g) => n + g.sessions.length, 0);
  const shownBots = filter && filter !== "needs" ? [] : bots;
  const shown = shownRows + shownSessions + shownBots.length;
  const totalRows = filter ? items.filter((x) => x.triage === filter).length : items.length;
  const totalSessions = filter ? (sessions ?? []).filter((x) => x.triage === filter).length : (sessions?.length ?? 0);
  const restRows = totalRows - shownRows;
  const restSessions = totalSessions - shownSessions;
  const rest = restRows + restSessions;
  const moreLabel =
    restSessions === 0
      ? `${rest} more ${rest === 1 ? "project" : "projects"}`
      : restRows === 0
        ? `${rest} more ${rest === 1 ? "session" : "sessions"}`
        : `Show ${rest} more`;

  const startNewSession = () => {
    const targetId = items[0]?.project.id ?? data.projects?.[0]?.id;
    if (!targetId || health !== "online" || creatingSession) return;
    setCreatingSession(true);
    void createAndOpenSession(bridge, targetId, { refreshSessions: () => activity.refreshSessions() })
      .catch(() => undefined)
      .finally(() => setCreatingSession(false));
  };

  const projectMenuItems = (project: ProjectSummary): MenuItem[] => [
    {
      id: "new",
      label: "New session",
      disabled: health !== "online",
      run: () => void createAndOpenSession(bridge, project.id, { refreshSessions: () => activity.refreshSessions() }).catch(() => undefined),
    },
    ...(!device
      ? [
          { id: "sep", separator: true as const },
          { id: "delete", label: "Delete project…", danger: true, run: () => setDeletingProject(project) },
        ]
      : []),
  ];

  return (
    <div className="flex flex-col gap-1">
      <Card padding="sm">
        <div ref={list} role="group" aria-label="Projects" className="flex flex-col gap-2">
          {data.projects === null && <SkeletonList count={3} size="lg" twoLine />}
          {filter && shown === 0 && (
            <p className="flex h-ctl-lg items-center px-2 text-sm text-fg-3">
              {filter === "idle" ? "No projects are idle." : `${sessions !== null ? "No sessions" : "No projects"} in ${TRIAGE_LABEL[filter]}.`}
            </p>
          )}
          {groups.map((g) => (
            <div key={g.triage} role="group" aria-label={TRIAGE_LABEL[g.triage]} className="flex flex-col gap-1">
              <SectionHeader inset as="h2">
                {TRIAGE_LABEL[g.triage]}
              </SectionHeader>
              {g.sessions.map((s) => (
                <SessionRow key={sessionItemKey(s.project_id, s.id)} session={s} now={now} />
              ))}
              {g.triage === "needs" && shownBots.map((b) => <BotRow key={b.id} bot={b} />)}
              {g.rows.map(({ p, s }) => (
                <ProjectRow
                  key={p.id}
                  project={p}
                  state={s}
                  reply={data.replies.get(p.id)}
                  loaded={data.replies.has(p.id)}
                  now={now}
                  onMenu={(e) => {
                    e.preventDefault();
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ project: p, x: e.clientX > 0 ? e.clientX : r.right, y: e.clientY > 0 ? e.clientY : r.bottom });
                  }}
                />
              ))}
            </div>
          ))}
        </div>
      </Card>
      {/* Polish step 2 (F5): the actions are not rows of the card: a quiet line under it, the "+" on the cards' glyph column. */}
      <div className="flex items-center gap-1 px-2">
        {!device && (
          <Button variant="quiet" size="sm" icon={Plus} disabled={health !== "online"} onClick={onNewProject}>
            New project
          </Button>
        )}
        <Button
          variant="quiet"
          size="sm"
          icon={Plus}
          loading={creatingSession}
          disabled={health !== "online" || !data.projects?.length}
          onClick={startNewSession}
        >
          New session
        </Button>
        {(rest > 0 || (all && !filter)) && (
          <Button variant="quiet" size="sm" aria-expanded={all} onClick={() => setAll((v) => !v)} className="ml-auto">
            {all ? "Show fewer" : moreLabel}
          </Button>
        )}
      </div>
      <Presence show={menu !== null}>
        {menu && (
          <Suspense fallback={null}>
            <Menu label={`${menu.project.name} actions`} x={menu.x} y={menu.y} items={projectMenuItems(menu.project)} onClose={() => setMenu(null)} />
          </Suspense>
        )}
      </Presence>
      <Suspense fallback={null}>
        {deletingProject && <DeleteProjectDialog project={deletingProject} activeProjectId={null} onClose={() => setDeletingProject(null)} />}
      </Suspense>
    </div>
  );
}

function BotRow({ bot }: { bot: BotTabEntry }) {
  const state = bot.state === "failed" ? "Failed" : "Waiting for you";
  return (
    <ListRow
      size="lg"
      title={bot.name}
      description={`Bot · ${state}`}
      leading={
        <span className={cn("flex -translate-y-2", STILL)}>
          <StateGlyph state={bot.glyph} size={14} box={16} label />
        </span>
      }
      tip={`${bot.name}: ${state}`}
      onClick={() => navigateToBot(bot.id)}
    />
  );
}

/** Decision 96 (criterion 36): a session row of Home — its glyph, title, the project as meta and its state in words. */
function SessionRow({ session, now }: { session: GlobalSession; now: number }) {
  const host = useHost();
  const computerName = computerNameForProject(host.computers, host.computerOfProject, session.project_id);
  const title = sessionTitle(session);
  const state = sessionStateWord(session);
  // Its group ("Working") and its meta ("queued") say a state once; the glyph's label and the tip still name it.
  const when = session.state === "queued" ? null : sessionMeta(session, now);
  // Who runs the session (the harness this one drives), between where and how it is: "Atlas API · Claude Code · Waiting for you".
  const agent = sessionAgentName(session.model, useAcpNames());
  return (
    <ListRow
      size="lg"
      title={title}
      description={[computerName, session.project_name, agent, session.state !== "working" && state].filter(Boolean).join(" · ")}
      meta={when ?? undefined}
      leading={
        <span className={cn("flex -translate-y-2", session.state !== "working" && STILL)}>
          <StateGlyph state={sessionGlyph(session)} size={14} box={16} label />
        </span>
      }
      tip={`${title} — ${[computerName, session.project_name].filter(Boolean).join(" · ")}: ${state}`}
      onClick={() => {
        navigate(session.project_id, null, session.id);
        focusSoon(visibleComposer, { timeout: 3000 });
      }}
    />
  );
}

function ProjectRow({
  project,
  state,
  reply,
  loaded,
  now,
  onMenu,
}: {
  project: ProjectSummary;
  state: OrchestratorState;
  reply: Reply | null | undefined;
  loaded: boolean;
  now: number;
  onMenu(e: MouseEvent<HTMLElement>): void;
}) {
  const host = useHost();
  const computerName = computerNameForProject(host.computers, host.computerOfProject, project.id);
  const line = stateLine(state, now, project.updated_at);
  const second = secondLine(state, reply, loaded);
  // Decision 91k: the glyph carries the state's tone; the words stay neutral.
  // B54: a project never started says "No requests yet" once (its state line and its second line were the same words).
  // A working row is under "Working": its second line says who is at work.
  const status = state.kind === "needs" ? `${line}${second ? " · " : ""}` : "";
  return (
    <div onContextMenu={onMenu}>
      <ListRow
        size="lg"
        title={project.name}
        description={`${computerName ? `${computerName} · ` : ""}${status}${second}`}
        // B6: the sidebar's time, from the same function (since the last turn, else since the project changed).
        // "new" says no more than "No requests yet" under the name.
        meta={state.kind === "new" && !reply ? undefined : (projectWhen(state, now, project.updated_at) ?? undefined)}
        // Decision 76: only a project that is working right now turns its arc; a needs-you row does not pulse. C2: the glyph sits
        // on the name's line (the 20px title line's centre is 8px above the 36px two-line block's centre).
        leading={
          <span className={cn("flex -translate-y-2", state.kind !== "working" && STILL)}>
            {isPending(state) ? <Skeleton shape="circle" className="size-3" /> : <OrchestratorGlyph state={state.kind} />}
          </span>
        }
        tip={`${project.name}${computerName ? ` (${computerName})` : ""} — ${line}${second ? `\n${second}` : ""}`}
        onClick={() => {
          navigate(project.id);
          // Decision 35: the opened project's composer takes focus (the row that had it is gone with Home).
          focusSoon(visibleComposer, { timeout: 3000 });
        }}
      />
    </div>
  );
}

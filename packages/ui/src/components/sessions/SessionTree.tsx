import type { GlobalSession, ProjectSummary } from "@octo/agent-client";
import { ChevronRight, Ellipsis, GitBranch, Plus, RefreshCw } from "lucide-react";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { usePhone } from "../../lib/phone";
import { CLOCK_SIDEBAR_MS } from "../../lib/constants";
import { formatRelative } from "../../lib/format";
import { useLatest, useNow, useScrollFade } from "../../lib/hooks";
import type { AcpName } from "../../lib/models";
import { sessionAgentName } from "../../lib/sessionAgent";
import type { OrchestratorState } from "../../lib/orchestrator";
import { deviceMayWorkspace, ON_YOUR_COMPUTER } from "../../lib/remoteDevice";
import { projectRowLines } from "../../lib/orchestratorMore";
import { hrefFor, navigate } from "../../lib/route";
import { useRovingRows } from "../../lib/rovingRows";
import { computerSectionLabel, groupByComputer, parseClosedComputers, sessionItemKey } from "../../lib/sessions/computers";
import { createAndOpenSession } from "../../lib/sessions/createSession";
import { archiveSessionCleanly, canArchiveSession, deleteSessionCleanly, reopensOnUndo, unarchiveSession } from "../../lib/sessions/deleteSession";
import { canMoveToWorktree, deleteCopy, failureText, sessionWorkspaceLabel } from "../../lib/sessions/model";
import { hasSessionMessages, isLive, sessionGlyph, sessionMeta, sessionTitle } from "../../lib/sessions/tree";
import { isOpen, parseOpen, projectSummary, treeKey, TREE_ALL, type KeyRow } from "../../lib/sessions/treeRows";
import { flatSessions, pinNeedsYou, treeSessions, withOpenSession } from "../../lib/sessions/flat";
import { orchestratorGlyph, type GlyphState } from "../../lib/stateGlyph";
import { jsonCodec, PREFS, usePersistentState } from "../../lib/storage";
import { togglePinnedProject, usePinnedProjects } from "../../lib/pinnedProjectsPref";
import { useActivity } from "../../state/activity";
import { useAppBridge, useAppState } from "../../state/app";
import { useHost, type ConnectedComputer } from "../../state/host";
import { useAcpNames } from "../../state/models";
import { useNav } from "../../state/nav";
import { useOrchestrators } from "../../state/orchestrators";
import { useSessionIndex } from "../../state/sessionIndex";
import { useTabFlags } from "../../state/tabFlags";
import { sessionTab } from "../../state/workspace/layout";
import { requestSession } from "../../state/workspace/sessionsStart";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { MiddleText } from "../primitives/MiddleText";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { SkeletonList } from "../primitives/Skeleton";
import { StateGlyph } from "../primitives/StateGlyph";
import { TextField } from "../primitives/TextField";
import { ConfirmDelete } from "./parts";

/** Plain left click on a row link: modified clicks keep the browser's new-tab behaviour. */
function isPlainPrimaryClick(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

const Menu = lazy(() => import("../primitives/Menu").then((m) => ({ default: m.Menu })));
const MoveToWorktreeDialog = lazy(() => import("../shared/MoveToWorktreeDialog").then((m) => ({ default: m.MoveToWorktreeDialog })));
const DeleteProjectDialog = lazy(() => import("../shared/DeleteProjectDialog").then((m) => ({ default: m.DeleteProjectDialog })));

/** How long "Archived. Undo" stays; afterwards Ctrl+K still finds the session. */
const UNDO_MS = 10_000;

const openCodec = jsonCodec(parseOpen);
const closedComputersCodec = jsonCodec(parseClosedComputers);

export type SessionTreeProps = {
  /** `tree`: projects with their sessions; `sessions`: one flat list across projects (decision 96). */
  mode: "tree" | "sessions";
  activeProjectId: string | null;
  /** The route's session; null: the project's default one (or none while an agent's tab is the route). */
  activeSessionId: string | null;
  /** An agent's tab is the route: no session row is the current one. */
  agentRoute: boolean;
  unseen: ReadonlySet<string>;
  canCreate: boolean;
  /** A row was picked (closes the drawer). */
  onPick(): void;
};

type MenuAt = (
  | { session: GlobalSession }
  | { project: ProjectSummary; open: boolean; anchor: HTMLElement | null }
  | { computer: ConnectedComputer; projects: readonly ProjectSummary[]; collapsed: boolean }
) & {
  x: number;
  y: number;
};

type Archived = { session: GlobalSession; replacementId: string | null; wasOpen: boolean; expiresAt: number };

/** Kept outside the tree: in a drawer layout, archiving the session on screen navigates, which unmounts it (D2). */
let keptArchive: Archived | null = null;

function useKeptArchive() {
  // No timer runs while no tree is mounted: an entry that ran out meanwhile is dropped here.
  const [archived, setState] = useState(() => (keptArchive && keptArchive.expiresAt > Date.now() ? keptArchive : (keptArchive = null)));
  const setArchived = useCallback((next: Archived | null) => {
    keptArchive = next;
    setState(next);
  }, []);
  return [archived, setArchived] as const;
}

/**
 * The sidebar's main navigation (UI decision 96): "Projects and sessions" — a `role="tree"` of project rows (32px, the
 * decision-29 glyph summing up their sessions) and, under an open project, its sessions one step in — or "Sessions", a flat
 * list across projects, newest activity first. When multiple computers are connected in parallel (iPad), renders one
 * grouped section per computer (e.g. `Sessions · Mac`, `Sessions · Mac 2` or `Projects · Mac`, `Projects · Mac 2`).
 */
export function SessionTree(props: SessionTreeProps) {
  const bridge = useAppBridge();
  const { projects, health } = useAppState();
  const host = useHost();
  const device = host.remoteDevice !== undefined;
  const computers = host.computers;
  const hasComputers = computers !== undefined && computers.length > 0;
  const activity = useActivity();
  const nav = useNav();
  const index = useSessionIndex(projects);
  const now = useNow(true, CLOCK_SIDEBAR_MS);
  const orchestrators = useOrchestrators(props.mode === "tree" ? projects : null);
  const acp = useAcpNames();
  const pinnedProjectIds = usePinnedProjects();
  const pinnedProjects = useMemo(() => new Set(pinnedProjectIds), [pinnedProjectIds]);
  const [stored, setStored] = usePersistentState(PREFS.sidebarOpen, openCodec);
  const [closedComputers, setClosedComputers] = usePersistentState(PREFS.sidebarComputersClosed, closedComputersCodec);
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<GlobalSession | null>(null);
  const [deletingProject, setDeletingProject] = useState<ProjectSummary | null>(null);
  const [moving, setMoving] = useState<GlobalSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [archived, setArchived] = useKeptArchive();
  const undoLine = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!archived) return;
    // Never pulled from under focus or the pointer: the line then gets another round.
    const timer = window.setTimeout(() => {
      setArchived(undoLine.current?.matches(":hover, :focus-within") ? { ...archived, expiresAt: Date.now() + UNDO_MS } : null);
    }, archived.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [archived, setArchived]);
  const list = useRef<HTMLUListElement>(null);
  useScrollFade(list, "y");
  useRovingRows(list);
  const phone = usePhone();

  // Pinned projects stay on top; within pinned and unpinned, newest project first by creation so rows never jump.
  const ordered = useMemo(() => {
    if (!projects) return null;
    return projects
      .map((p) => ({
        p,
        pin: pinnedProjects.has(p.id) ? 1 : 0,
        ts: Date.parse(p.created_at),
      }))
      .sort((a, b) => b.pin - a.pin || b.ts - a.ts || a.p.id.localeCompare(b.p.id))
      .map((x) => x.p);
  }, [projects, pinnedProjects]);
  const defaultOf = (pid: string) => index.byProject.get(pid)?.find((s) => s.default ?? s.current)?.id ?? null;
  const currentSession = props.agentRoute ? null : (props.activeSessionId ?? (props.activeProjectId ? defaultOf(props.activeProjectId) : null));
  const openKey = props.activeProjectId && currentSession ? sessionItemKey(props.activeProjectId, currentSession) : null;
  // Decision F3: what needs the person is pinned on top; both groups keep the stable order by start.
  const emptyPinned = useMemo<{ needs: GlobalSession[]; rest: GlobalSession[] }>(() => ({ needs: [], rest: [] }), []);
  const pinned = useMemo(
    () => (props.mode === "sessions" ? pinNeedsYou(withOpenSession(flatSessions(index.all), index.all, openKey)) : emptyPinned),
    [props.mode, index.all, openKey, emptyPinned],
  );
  const flat = useMemo(() => (props.mode === "sessions" ? [...pinned.needs, ...pinned.rest] : []), [props.mode, pinned]);
  const loading = projects === null && health !== "offline";
  // The skeleton stays until the index has loaded: the list takes its final shape once, not empty → partial → whole.
  const sessionsLoading = props.mode === "sessions" && health !== "offline" && projects !== null && projects.length > 0 && !index.loaded;

  const toggle = useCallback((pid: string, open: boolean) => setStored((s) => ({ ...s, [pid]: open })), [setStored]);
  const act = useCallback(
    async (call: () => Promise<unknown>) => {
      setError(null);
      setBusy(true);
      try {
        await call();
        activity.refreshSessions();
        return true;
      } catch (e) {
        setError(failureText(e));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [activity],
  );
  const showSession = (projectId: string, sessionId: string) => {
    const ws = nav.workspace();
    if (ws?.showSession) ws.showSession(sessionId);
    else navigate(projectId, null, sessionId);
  };
  const undoArchive = ({ session: s, replacementId, wasOpen }: Archived) => {
    setArchived(null);
    void act(async () => {
      await unarchiveSession(bridge, s.project_id, s.id, replacementId !== null);
      if (s.project_id === props.activeProjectId && reopensOnUndo(wasOpen, replacementId, currentSession)) showSession(s.project_id, s.id);
    });
  };
  const menuItems = (s: GlobalSession): MenuItem[] => {
    const projectSessions = index.byProject.get(s.project_id) ?? [];
    // Rename, move, archive and delete are full-workspace routes: a device without it is told where they are.
    const mayChange = deviceMayWorkspace(host.remoteDevice);
    const items: MenuItem[] = mayChange
      ? [{ id: "rename", label: "Rename", run: () => setRenaming(sessionItemKey(s.project_id, s.id)) }]
      : [{ id: "locked", caption: ON_YOUR_COMPUTER }];
    if (s.project_id === props.activeProjectId) items.push({ id: "tab", label: "Open in new tab", run: () => nav.workspace()?.openSession(s.id) });
    if (mayChange && bridge.moveSessionToWorktree && canMoveToWorktree(s)) {
      items.push({ id: "worktree", label: "Move to worktree…", run: () => setMoving(s) });
    }
    if (s.state === "working" || s.state === "waiting")
      items.push({ id: "stop", label: "Stop", run: () => void act(() => bridge.stopSession(s.project_id, s.id)) });
    if (mayChange && bridge.patchSession && canArchiveSession(s, projectSessions)) {
      items.push({
        id: "archive",
        label: "Archive",
        run: () =>
          void act(async () => {
            const wasOpen = s.project_id === props.activeProjectId && s.id === currentSession;
            const res = await archiveSessionCleanly(bridge, s.project_id, s, projectSessions);
            setArchived({ session: s, replacementId: res.replacementId, wasOpen, expiresAt: Date.now() + UNDO_MS });
            if (wasOpen && res.replacementId) showSession(s.project_id, res.replacementId);
          }),
      });
    }
    // No project action here (D23): deleting a project is on the project's own row, Home and its settings.
    if (mayChange && bridge.deleteSession)
      items.push({ id: "sep", separator: true }, { id: "delete", label: "Delete session…", danger: true, run: () => setDeleting(s) });
    return items;
  };
  const menuPoint = (e: MouseEvent | KeyboardEvent, el?: HTMLElement | null) => {
    e.preventDefault();
    const r = (el ?? (e.currentTarget instanceof HTMLElement ? e.currentTarget : null))?.getBoundingClientRect();
    const x = "clientX" in e && e.clientX > 0 ? e.clientX : (r?.right ?? 0);
    const y = "clientY" in e && e.clientY > 0 ? e.clientY : (r?.bottom ?? 0);
    return { x, y };
  };
  const openMenu = useCallback((s: GlobalSession, e: MouseEvent | KeyboardEvent, el?: HTMLElement | null) => setMenu({ session: s, ...menuPoint(e, el) }), []);
  // 11a / A6: a project row's menu (Shift+F10, the ContextMenu key, a right click, a long press on the phone): the "+" and the
  // chevron of the row, for the keyboard and for the phone (which shows the chevron only).
  const openProjectMenu = useCallback((p: ProjectSummary, open: boolean, e: MouseEvent | KeyboardEvent, el?: HTMLElement | null) => {
    const anchor = el ?? (e.currentTarget instanceof HTMLElement ? e.currentTarget : null);
    setMenu({ project: p, open, anchor, ...menuPoint(e, anchor) });
  }, []);
  const activeProjectIdRef = useLatest(props.activeProjectId);
  const onPickRef = useLatest(props.onPick);
  const createSession = useCallback(
    (projectId: string) => {
      void act(async () => {
        const ws = projectId === activeProjectIdRef.current ? nav.workspace() : null;
        await createAndOpenSession(bridge, projectId, {
          openInWorkspace: ws ? (id) => ws.openSession(id) : undefined,
        });
        onPickRef.current();
      });
    },
    [act, activeProjectIdRef, nav, bridge, onPickRef],
  );
  const projectMenuItems = (m: { project: ProjectSummary; open: boolean; anchor: HTMLElement | null }): MenuItem[] => [
    {
      id: "new",
      label: "New session",
      disabled: !props.canCreate,
      run: () => createSession(m.project.id),
    },
    {
      id: "pin",
      label: pinnedProjects.has(m.project.id) ? "Unpin project" : "Pin project",
      run: () => void togglePinnedProject(m.project.id),
    },
    { id: "toggle", label: m.open ? "Hide sessions" : "Show sessions", run: () => toggle(m.project.id, !m.open) },
    ...(!device
      ? [
          { id: "sep-del", separator: true as const },
          { id: "delete", label: "Delete project…", danger: true, run: () => setDeletingProject(m.project) },
        ]
      : []),
  ];
  const computerMenuItems = (m: { computer: ConnectedComputer; projects: readonly ProjectSummary[]; collapsed: boolean }): MenuItem[] => {
    const canNew = m.computer.status === "online" && !m.computer.remoteDevice?.readOnly && m.projects.length > 0;
    const defaultPid = props.activeProjectId && m.projects.some((p) => p.id === props.activeProjectId) ? props.activeProjectId : m.projects[0]?.id;
    return [
      {
        id: "toggle",
        label: m.collapsed ? "Show" : "Hide",
        run: () => setClosedComputers((c) => ({ ...c, [m.computer.id]: !m.collapsed })),
      },
      ...(canNew && defaultPid ? [{ id: "new", label: "New session", run: () => createSession(defaultPid) }] : []),
      ...(host.reconnectComputer ? [{ id: "reconnect", label: "Reconnect", run: () => host.reconnectComputer?.(m.computer.id) }] : []),
      ...(host.openHostSwitcher ? [{ id: "manage", label: "Manage computers…", run: () => host.openHostSwitcher?.() }] : []),
      ...(host.disconnectComputer
        ? [
            { id: "sep-disc", separator: true as const },
            {
              id: "disconnect",
              label: `Disconnect ${m.computer.name}`,
              run: () => host.disconnectComputer?.(m.computer.id),
            },
          ]
        : []),
    ];
  };

  const tabFlags = useTabFlags();
  const buildProjectRow = useCallback(
    (p: ProjectSummary) => {
      const sessions = index.byProject.get(p.id) ?? [];
      const active = p.id === props.activeProjectId;
      const open = isOpen(
        stored,
        p.id,
        active,
        sessions.some((s) => !s.archived && isLive(s)),
      );
      const { shown, hidden } = treeSessions(sessions, showAll.has(p.id), active ? currentSession : null);
      const showMore = hidden > 0 && (!showAll.has(p.id) || shown.length < TREE_ALL || tabFlags.sessions);
      return { p, sessions, active, open, shown, hidden, showMore };
    },
    [index.byProject, props.activeProjectId, stored, showAll, currentSession, tabFlags.sessions],
  );
  // The rows in screen order, for the keyboard (each row's main element has `id` = its key).
  const projectRows = useMemo(() => {
    if (props.mode !== "tree" || hasComputers) return [];
    return (ordered ?? []).map(buildProjectRow);
  }, [props.mode, hasComputers, ordered, buildProjectRow]);

  const computerSections = useMemo(() => {
    if (!hasComputers) return [];
    const projBuckets = groupByComputer(ordered ?? [], computers, (p) => p.id, host.computerOfProject);
    const sesBuckets = groupByComputer(index.all, computers, (s) => s.project_id, host.computerOfProject);
    return computers.map((comp) => {
      const compProjects = projBuckets.get(comp.id) ?? [];
      const compSessions = sesBuckets.get(comp.id) ?? [];
      const compPinned = props.mode === "sessions" ? pinNeedsYou(withOpenSession(flatSessions(compSessions), compSessions, openKey)) : emptyPinned;
      const compFlat = props.mode === "sessions" ? [...compPinned.needs, ...compPinned.rest] : [];
      const compRows = props.mode === "tree" ? compProjects.map(buildProjectRow) : [];
      return {
        computer: comp,
        collapsed: closedComputers[comp.id] === true,
        projects: compProjects,
        pinned: compPinned,
        flat: compFlat,
        rows: compRows,
      };
    });
  }, [hasComputers, computers, ordered, index.all, openKey, host.computerOfProject, props.mode, emptyPinned, buildProjectRow, closedComputers]);

  const keyRows = useMemo<(KeyRow & { session?: GlobalSession })[]>(() => {
    const rows: (KeyRow & { session?: GlobalSession })[] = [];
    if (hasComputers) {
      for (const sec of computerSections) {
        if (sec.collapsed) continue;
        if (props.mode === "sessions") {
          for (const s of sec.flat) rows.push({ id: rowId("s", sessionItemKey(s.project_id, s.id)), level: 2, title: sessionTitle(s), session: s });
        } else {
          for (const { p, open, shown, showMore } of sec.rows) {
            rows.push({ id: rowId("p", p.id), level: 1, open, title: p.name });
            if (open) {
              for (const s of shown) rows.push({ id: rowId("s", sessionItemKey(s.project_id, s.id)), level: 2, title: sessionTitle(s), session: s });
              if (showMore) rows.push({ id: rowId("m", p.id), level: 2, title: "Show all" });
            }
          }
        }
      }
      return rows;
    }
    if (props.mode === "sessions") {
      for (const s of flat) rows.push({ id: rowId("s", sessionItemKey(s.project_id, s.id)), level: 2, title: sessionTitle(s), session: s });
      return rows;
    }
    for (const { p, open, shown, showMore } of projectRows) {
      rows.push({ id: rowId("p", p.id), level: 1, open, title: p.name });
      if (open) {
        for (const s of shown) rows.push({ id: rowId("s", sessionItemKey(s.project_id, s.id)), level: 2, title: sessionTitle(s), session: s });
        if (showMore) rows.push({ id: rowId("m", p.id), level: 2, title: "Show all" });
      }
    }
    return rows;
  }, [hasComputers, computerSections, props.mode, flat, projectRows]);

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.target instanceof HTMLInputElement || e.altKey || e.ctrlKey || e.metaKey) return;
    const at = keyRows.findIndex((r) => r.id === (document.activeElement?.id ?? ""));
    if (at < 0) return;
    const row = keyRows[at];
    const menuKey = e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (row?.session && menuKey) return openMenu(row.session, e, focused);
    const project = menuKey && row?.level === 1 && !row.session ? ordered?.find((p) => rowId("p", p.id) === row.id) : undefined;
    if (project) return openProjectMenu(project, row?.open === true, e, focused);
    if (props.mode === "sessions" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
    const move = treeKey(e.key, props.mode === "sessions" ? keyRows.map((r) => ({ ...r, level: 1 as const, open: false })) : keyRows, at);
    if (!move) return;
    if ("toggle" in move && props.mode === "sessions") return;
    e.preventDefault();
    if ("toggle" in move) toggle(move.toggle.replace(/^tree-p-/, ""), move.open);
    else document.getElementById(keyRows[move.focus]?.id ?? "")?.focus();
  };

  const onRenameDone = useCallback(
    (s: GlobalSession, title: string | null) => {
      setRenaming(null);
      const patch = bridge.patchSession;
      if (title !== null && patch) void act(() => patch(s.project_id, s.id, { title }));
    },
    [bridge.patchSession, act],
  );
  const onOpenProject = useCallback(
    (pid: string, open: boolean) => {
      if (!open) toggle(pid, true);
      onPickRef.current();
    },
    [toggle, onPickRef],
  );

  const renderSessionRow = (s: GlobalSession, inTree: boolean) => {
    const sk = sessionItemKey(s.project_id, s.id);
    return (
      <TreeSessionRow
        key={sk}
        rowKey={sk}
        session={s}
        inTree={inTree}
        // The open project's name is already on screen: its rows give that room to the title. A "New session" keeps it.
        showProject={!inTree && (s.project_id !== props.activeProjectId || !hasSessionMessages(s))}
        selected={s.project_id === props.activeProjectId && s.id === currentSession}
        renaming={renaming === sk}
        now={now}
        acp={acp}
        phone={phone}
        onPick={props.onPick}
        onOpenMenu={openMenu}
        onRenameDone={onRenameDone}
      />
    );
  };

  const renderTreeRows = (rows: typeof projectRows, canCreateHere: boolean) =>
    rows.map(({ p, sessions, active, open, shown, hidden, showMore }) => (
      <li key={p.id} role="none" className="flex flex-col">
        <ProjectRow
          project={p}
          sessions={sessions}
          active={active && (!open || !shown.some((s) => s.id === currentSession))}
          open={open}
          unseen={props.unseen.has(p.id) && !active}
          state={orchestrators.get(p.id) ?? { kind: "idle", at: p.updated_at }}
          now={now}
          canCreate={canCreateHere}
          onToggle={toggle}
          onOpen={onOpenProject}
          onNew={createSession}
          onMenu={openProjectMenu}
        />
        {open && (shown.length > 0 || showMore) && (
          <ul role="group" className="flex flex-col">
            {shown.map((s) => renderSessionRow(s, true))}
            {showMore && (
              <li role="none" data-tree-row data-tree-level={2}>
                <ListRow
                  role="treeitem"
                  level={2}
                  id={rowId("m", p.id)}
                  size="sm"
                  tone="quiet"
                  leading={<span />}
                  title={showAll.has(p.id) ? "Open Sessions" : `Show all (${shown.length + hidden})`}
                  onClick={() => {
                    if (!showAll.has(p.id) || shown.length < TREE_ALL) return setShowAll((all) => new Set(all).add(p.id));
                    requestSession(p.id, "");
                    const ws = nav.workspace();
                    if (active && ws) ws.openTool("sessions");
                    else window.location.hash = hrefFor(p.id);
                    props.onPick();
                  }}
                />
              </li>
            )}
          </ul>
        )}
      </li>
    ));

  const renderFlatSessions = (sectionPinned: { needs: GlobalSession[]; rest: GlobalSession[] }, sectionFlat: GlobalSession[]) => (
    <>
      {sectionPinned.needs.length > 0 && (
        <>
          {/* Decision F3: Home's "Needs you" pinned on top, captioned like the section; no caption when nothing needs you. */}
          <GroupCaption first>Needs you</GroupCaption>
          {sectionPinned.needs.map((s) => renderSessionRow(s, false))}
          {sectionPinned.rest.length > 0 && <GroupCaption>Other sessions</GroupCaption>}
        </>
      )}
      {(sectionPinned.needs.length > 0 ? sectionPinned.rest : sectionFlat).map((s) => renderSessionRow(s, false))}
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!hasComputers && (projects ? projects.length > 0 : health !== "offline") && (
        <SectionHeader
          line="sidebar"
          className="mt-4 mb-1 shrink-0"
          {...(props.mode === "sessions"
            ? {
                aside: (
                  <IconButton
                    icon={Plus}
                    size="xs"
                    label="New session"
                    disabled={!props.canCreate || !projects?.length}
                    onClick={() => {
                      const targetId = props.activeProjectId ?? ordered?.[0]?.id;
                      if (targetId) createSession(targetId);
                    }}
                  />
                ),
              }
            : {})}
        >
          {props.mode === "sessions" ? "Sessions" : "Projects"}
        </SectionHeader>
      )}
      {error && (
        <Notice tone="error" className="px-2 pb-1">
          {error}
        </Notice>
      )}
      <ul
        ref={list}
        role="tree"
        aria-label={props.mode === "sessions" ? "Sessions" : "Projects and sessions"}
        onKeyDown={onKeyDown}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain fade-y"
      >
        {!hasComputers && (loading || sessionsLoading) && <SkeletonList count={3} size={sessionsLoading ? "sm" : "md"} />}
        {hasComputers ? (
          computerSections.map((sec, idx) => {
            const comp = sec.computer;
            const canCreateHere = comp.status === "online" && !comp.remoteDevice?.readOnly && comp.offlineSnapshot == null;
            const showDot = computers.length > 1 || comp.status !== "online" || comp.offlineSnapshot != null;
            const statusTone =
              comp.status === "auth_error" || comp.status === "offline"
                ? "err"
                : comp.status === "reconnecting" || comp.offlineSnapshot != null
                  ? "warn"
                  : "ok";
            const statusWord =
              comp.status === "auth_error"
                ? "pairing expired"
                : comp.status === "offline"
                  ? "offline"
                  : comp.status === "reconnecting"
                    ? "reconnecting"
                    : comp.offlineSnapshot != null
                      ? "offline cache"
                      : "online";
            const defaultNewId =
              props.activeProjectId && sec.projects.some((p) => p.id === props.activeProjectId) ? props.activeProjectId : sec.projects[0]?.id;
            const sectionBusy = comp.status === "reconnecting" || ((loading || sessionsLoading) && comp.status === "online" && sec.projects.length === 0);
            return (
              <li key={`comp-${comp.id}`} role="none" data-computer-section={comp.id} className="flex flex-col">
                <SectionHeader
                  line="sidebar"
                  className={idx === 0 ? "mt-4 mb-1 shrink-0" : "mt-3 mb-1 shrink-0"}
                  aside={
                    // 24px buttons with 40px touch zones: a 40px pitch keeps the zones apart (the phone's buttons are 44px).
                    <span className="flex shrink-0 items-center touch:mr-1 touch:gap-4 phone:mr-0 phone:gap-0">
                      {(comp.status === "offline" || comp.status === "auth_error") && host.reconnectComputer && (
                        <IconButton icon={RefreshCw} size="xs" label={`Reconnect ${comp.name}`} onClick={() => host.reconnectComputer?.(comp.id)} />
                      )}
                      {props.mode === "sessions" && canCreateHere && defaultNewId && (
                        <IconButton icon={Plus} size="xs" label={`New session on ${comp.name}`} onClick={() => createSession(defaultNewId)} />
                      )}
                      <IconButton
                        icon={Ellipsis}
                        size="xs"
                        label={`Actions for ${comp.name}`}
                        aria-haspopup="menu"
                        onClick={(e) =>
                          setMenu({
                            computer: comp,
                            projects: sec.projects,
                            collapsed: sec.collapsed,
                            ...menuPoint(e, e.currentTarget),
                          })
                        }
                      />
                      <IconButton
                        icon={ChevronRight}
                        size="xs"
                        aria-expanded={!sec.collapsed}
                        label={sec.collapsed ? `Show ${comp.name}` : `Hide ${comp.name}`}
                        className={cn(!sec.collapsed && "[&_svg]:rotate-90")}
                        onClick={() => setClosedComputers((c) => ({ ...c, [comp.id]: !sec.collapsed }))}
                      />
                    </span>
                  }
                >
                  <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
                    {showDot && (
                      <span
                        aria-hidden
                        className={cn("size-1.5 shrink-0 rounded-full", statusTone === "err" ? "bg-err" : statusTone === "warn" ? "bg-warn" : "bg-ok")}
                      />
                    )}
                    <span className="min-w-0 truncate">{computerSectionLabel(props.mode, comp.name)}</span>
                    <span className="sr-only">, {statusWord}</span>
                  </span>
                </SectionHeader>
                {!sec.collapsed && (
                  <>
                    {sectionBusy && sec.projects.length === 0 ? (
                      <SkeletonList count={2} size="sm" />
                    ) : (
                      <ul role="group" className="flex flex-col">
                        {comp.status === "auth_error" && sec.projects.length === 0 ? (
                          <li role="none">
                            <ListRow
                              size="sm"
                              tone="quiet"
                              title="Pairing expired · Re-pair"
                              onClick={() => {
                                props.onPick();
                                host.openHostSwitcher?.();
                              }}
                            />
                          </li>
                        ) : comp.status === "offline" && sec.projects.length === 0 ? (
                          <li role="none">
                            <ListRow size="sm" tone="quiet" title="Offline · Tap to reconnect" onClick={() => host.reconnectComputer?.(comp.id)} />
                          </li>
                        ) : props.mode === "sessions" ? (
                          <>
                            {!sessionsLoading && renderFlatSessions(sec.pinned, sec.flat)}
                            {!loading && !sessionsLoading && index.loaded && sec.flat.length === 0 && (
                              <li role="none" data-sessions-empty className="flex h-ctl-sm items-center px-2 text-xs text-fg-3">
                                {sec.projects.length === 0 ? "No projects yet" : "No sessions yet"}
                              </li>
                            )}
                          </>
                        ) : (
                          <>
                            {renderTreeRows(sec.rows, canCreateHere)}
                            {!loading && sec.projects.length === 0 && (
                              <li role="none" className="flex h-ctl-sm items-center px-2 text-xs text-fg-3">
                                No projects yet
                              </li>
                            )}
                          </>
                        )}
                      </ul>
                    )}
                  </>
                )}
              </li>
            );
          })
        ) : props.mode === "sessions" ? (
          <>
            {!sessionsLoading && renderFlatSessions(pinned, flat)}
            {!loading && !sessionsLoading && index.loaded && (projects?.length ?? 0) > 0 && flat.length === 0 && (
              <li role="none" data-sessions-empty className="flex h-ctl-sm items-center px-2 text-xs text-fg-3">
                No sessions yet
              </li>
            )}
          </>
        ) : (
          renderTreeRows(projectRows, props.canCreate)
        )}
      </ul>
      {archived && (
        // Under the list, so no row moves when it appears.
        <div ref={undoLine} className="shrink-0">
          <Notice
            tone="success"
            className="px-2 py-1"
            action={
              <Button variant="link" size="xs" onClick={() => undoArchive(archived)}>
                Undo
              </Button>
            }
          >
            Archived
          </Notice>
        </div>
      )}
      <Presence show={menu !== null}>
        {menu && (
          <Suspense fallback={null}>
            <Menu
              label={"session" in menu ? "Session actions" : "computer" in menu ? `${menu.computer.name} actions` : `${menu.project.name} actions`}
              x={menu.x}
              y={menu.y}
              items={"session" in menu ? menuItems(menu.session) : "computer" in menu ? computerMenuItems(menu) : projectMenuItems(menu)}
              onClose={() => setMenu(null)}
            />
          </Suspense>
        )}
      </Presence>
      {deleting && (
        <ConfirmDelete
          {...deleteCopy(deleting)}
          busy={busy}
          error={deleteError}
          onClose={() => {
            setDeleting(null);
            setDeleteError(null);
          }}
          onConfirm={() => {
            if (!bridge.deleteSession) return;
            const target = deleting;
            setDeleteError(null);
            setBusy(true);
            void deleteSessionCleanly(bridge, target.project_id, target)
              .then(
                (res) => {
                  if (target.project_id === props.activeProjectId) {
                    nav.workspace()?.dropTab?.(sessionTab(target.id));
                    if (target.id === currentSession && res.replacementId) showSession(target.project_id, res.replacementId);
                  }
                  activity.refreshSessions();
                  setDeleting(null);
                },
                (e: unknown) => setDeleteError(failureText(e)),
              )
              .finally(() => setBusy(false));
          }}
        />
      )}
      <Suspense fallback={null}>
        {deletingProject && <DeleteProjectDialog project={deletingProject} activeProjectId={props.activeProjectId} onClose={() => setDeletingProject(null)} />}
      </Suspense>
      <Suspense fallback={null}>{moving && <MoveToWorktreeDialog projectId={moving.project_id} session={moving} onClose={() => setMoving(null)} />}</Suspense>
    </div>
  );
}

const TreeSessionRow = memo(function TreeSessionRow({
  rowKey,
  session: s,
  inTree,
  showProject,
  selected,
  renaming,
  now,
  acp,
  phone,
  onPick,
  onOpenMenu,
  onRenameDone,
}: {
  rowKey: string;
  session: GlobalSession;
  inTree: boolean;
  /** The flat list names a row's project, except the open one's. */
  showProject: boolean;
  selected: boolean;
  renaming: boolean;
  now: number;
  acp: readonly AcpName[];
  phone: boolean;
  onPick(): void;
  onOpenMenu(s: GlobalSession, e: MouseEvent | KeyboardEvent): void;
  onRenameDone(s: GlobalSession, title: string | null): void;
}) {
  const meta = sessionMeta(s, now);
  const wsLabel = sessionWorkspaceLabel(s);
  const tipDetail = [inTree ? "" : s.project_name, sessionAgentName(s.model, acp), wsLabel ? `Worktree: ${wsLabel}` : "", inTree ? "" : meta]
    .filter(Boolean)
    .join(" · ");
  return (
    <li role="none" data-tree-row data-touch-menu="" data-tree-level={inTree ? 2 : 1} className="group/r relative" onContextMenu={(e) => onOpenMenu(s, e)}>
      {renaming ? (
        <RenameRow
          initial={sessionTitle(s)}
          inTree={inTree}
          leading={<StateGlyph state={sessionGlyph(s)} size={12} box={16} label />}
          onDone={(title) => onRenameDone(s, title)}
        />
      ) : (
        <ListRow
          role="treeitem"
          aria-haspopup="menu"
          level={inTree ? 2 : 1}
          id={rowId("s", rowKey)}
          size="sm"
          tone={selected ? "default" : "quiet"}
          href={hrefFor(s.project_id, null, s.id)}
          onClick={(e) => {
            if (!isPlainPrimaryClick(e)) return;
            e.preventDefault();
            navigate(s.project_id, null, s.id);
            onPick();
          }}
          selected={selected}
          leading={<StateGlyph state={sessionGlyph(s)} size={12} box={16} label />}
          title={
            <>
              {sessionTitle(s)}
              {!phone && ((!inTree && s.project_name) || wsLabel || (s.default ?? s.current)) && (
                <span className="sr-only">
                  {!inTree && s.project_name ? `, ${s.project_name}` : ""}
                  {wsLabel ? `, worktree ${wsLabel}` : ""}
                  {(s.default ?? s.current) ? ", default" : ""}
                </span>
              )}
            </>
          }
          // 7b: the tooltip names the agent that runs the session (the flat list adds its project and age).
          tip={[sessionTitle(s), tipDetail].filter(Boolean).join(" — ")}
          // Phone flat rows: project on a second line so the title is not crushed beside the meta (decision F3).
          description={phone && !inTree && showProject && s.project_name ? <span className="truncate text-fg-3">{s.project_name}</span> : undefined}
          // The flat list's meta is the project's name: it gives way before the title and keeps both ends of a long identifier
          // (desktop and tablet; a phone names the project in `description`).
          metaYields={!inTree && !phone}
          meta={
            inTree || wsLabel || (showProject && s.project_name && !phone) ? (
              <span aria-hidden data-tree-meta className="flex min-w-0 items-center justify-end gap-1 tabular-nums">
                {wsLabel && <Glyph icon={GitBranch} size={14} className="shrink-0 text-fg-3" />}
                {inTree || phone ? (
                  <span className="min-w-0 truncate">{meta}</span>
                ) : (
                  // A name of words reads from its start ("Billing w…"); one long identifier keeps its end ("pro…system").
                  showProject && s.project_name && <MiddleText text={s.project_name} {...(/\s/.test(s.project_name) ? { split: null } : {})} />
                )}
              </span>
            ) : phone && !inTree ? (
              <span aria-hidden data-tree-meta className="text-fg-3 tabular-nums">
                {meta}
              </span>
            ) : undefined
          }
        />
      )}
      {!renaming && (
        // The pointer's way to the row's menu; the keyboard's is Shift+F10 on the row (the button is out of the tree's a11y).
        <span data-tree-actions role="none" className="absolute top-0.5 right-1 touch:top-2">
          <IconButton
            icon={Ellipsis}
            size={phone ? "lg" : "xs"}
            tabIndex={-1}
            aria-hidden="true"
            label={`Actions for ${sessionTitle(s)}`}
            aria-haspopup="menu"
            onClick={(e) => onOpenMenu(s, e)}
          />
        </span>
      )}
    </li>
  );
});

/** A row's DOM id: what the keyboard focuses. */
function rowId(kind: "p" | "s" | "m", id: string): string {
  return `tree-${kind}-${id}`;
}

/**
 * A group's caption inside the flat list (decision F3): one step quieter than the section caption over it (`fg-3`, regular),
 * on the rows' glyph column. Every caption
 * sits 12px under what is above it: the first one 8px plus the section caption's own 4px bottom margin (flex margins do not collapse).
 */
function GroupCaption(props: { first?: boolean; children: string }) {
  return (
    <li role="none" data-group-caption className={cn("flex h-5 items-center pl-2 text-xs text-fg-3", props.first ? "mt-2 mb-1" : "mt-3 mb-1")}>
      <span aria-hidden>{props.children}</span>
    </li>
  );
}

/** The project's glyph from a precomputed summary (needs you > failed > working > queued > idle), else its orchestrator's. */
function projectGlyph(summaryGlyph: GlyphState | null, state: OrchestratorState, unseen: boolean): GlyphState {
  if (summaryGlyph === null) return orchestratorGlyph(state.kind, unseen);
  return summaryGlyph === "idle" && unseen ? "unseen" : summaryGlyph;
}

/** Finds the latest activity timestamp among active main sessions without sorting the entire list. */
function latestMainActivity(sessions: readonly GlobalSession[]): string | null {
  let latest: string | null = null;
  for (const s of sessions) {
    if (s.kind !== "main" || s.archived || !hasSessionMessages(s)) continue;
    if (latest === null || s.last_activity_at > latest) latest = s.last_activity_at;
  }
  return latest;
}

/** A project row of the tree: glyph, name, meta ("2 running", or the time since its last activity); "+", "⋯" and the chevron on hover. */
const ProjectRow = memo(function ProjectRow(props: {
  project: ProjectSummary;
  sessions: readonly GlobalSession[];
  active: boolean;
  open: boolean;
  unseen: boolean;
  state: OrchestratorState;
  now: number;
  canCreate: boolean;
  onToggle(projectId: string, open: boolean): void;
  onOpen(projectId: string, open: boolean): void;
  onNew(projectId: string): void;
  onMenu(project: ProjectSummary, open: boolean, e: MouseEvent): void;
}) {
  const phone = usePhone();
  const { glyph: summaryGlyph, running } = projectSummary(props.sessions);
  const latestAt = running === 0 ? latestMainActivity(props.sessions) : null;
  const lines = projectRowLines(props.state, props.now, props.project.updated_at);
  const meta = running > 1 ? `${running} running` : running === 1 ? null : latestAt ? formatRelative(latestAt, props.now) : lines.meta;
  const glyph = projectGlyph(summaryGlyph, props.state, props.unseen);
  return (
    <div
      data-tree-row
      data-touch-menu=""
      data-tree-project=""
      role="none"
      className="group/r relative"
      onContextMenu={(e) => props.onMenu(props.project, props.open, e)}
    >
      <ListRow
        role="treeitem"
        aria-haspopup="menu"
        level={1}
        expanded={props.open}
        id={rowId("p", props.project.id)}
        size="md"
        href={hrefFor(props.project.id)}
        onClick={(e) => {
          if (!isPlainPrimaryClick(e)) return;
          e.preventDefault();
          navigate(props.project.id);
          props.onOpen(props.project.id, props.open);
        }}
        selected={props.active}
        tip={props.project.name}
        leading={<StateGlyph state={glyph} size={14} box={16} label />}
        title={props.project.name}
        meta={
          <span aria-hidden data-tree-meta className="tabular-nums">
            {meta}
          </span>
        }
      />
      {/* The pointer's ways to these (the keyboard's: Shift+F10 on the row, ← / →): out of the tree's a11y. On the phone the
          chevron alone, a full 44px target. */}
      <span data-tree-actions role="none" className="absolute top-1 right-1 flex touch:top-2">
        {!phone && (
          <>
            <IconButton
              icon={Plus}
              size="xs"
              tabIndex={-1}
              aria-hidden="true"
              label={`New session in ${props.project.name}`}
              disabled={!props.canCreate}
              onClick={(e) => {
                e.stopPropagation();
                props.onNew(props.project.id);
              }}
            />
            <IconButton
              icon={Ellipsis}
              size="xs"
              tabIndex={-1}
              aria-hidden="true"
              label={`Actions for ${props.project.name}`}
              aria-haspopup="menu"
              onClick={(e) => {
                e.stopPropagation();
                props.onMenu(props.project, props.open, e);
              }}
            />
          </>
        )}
        <IconButton
          icon={ChevronRight}
          size={phone ? "lg" : "xs"}
          tabIndex={-1}
          aria-hidden="true"
          label={props.open ? `Hide the sessions of ${props.project.name}` : `Show the sessions of ${props.project.name}`}
          className={cn(props.open && "[&_svg]:rotate-90")}
          onClick={(e) => {
            e.stopPropagation();
            props.onToggle(props.project.id, !props.open);
          }}
        />
      </span>
    </div>
  );
});

/** Rename in place: Enter saves, Esc leaves it as it was (the row comes back). */
function RenameRow(props: { initial: string; inTree: boolean; leading: ReactNode; onDone(title: string | null): void }) {
  const [value, setValue] = useState(props.initial);
  const done = useRef(false);
  const finish = (title: string | null) => {
    if (done.current) return;
    done.current = true;
    props.onDone(title !== null && title.trim() !== "" && title.trim() !== props.initial ? title.trim() : null);
  };
  return (
    // The row's glyph stays and the text does not move: the field's frame steps 6px left into the gap and its text starts
    // where the title did (16px glyph + 8px gap; 6px back + 1px border + 5px padding).
    <div className={cn("flex h-ctl-sm items-center gap-2 pr-1 touch:h-ctl-lg", props.inTree ? "pl-6" : "pl-2")}>
      {props.leading}
      <TextField
        className="-ml-1.5 pl-1.5"
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the person just chose Rename: the field is what they asked for
        autoFocus
        aria-label="Session title"
        size="xs"
        value={value}
        maxLength={120}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finish(value);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            finish(null);
          }
        }}
        // All selected, the caret at the start: the field shows the title's beginning, as the row did.
        onFocus={(e) => {
          e.currentTarget.setSelectionRange(0, e.currentTarget.value.length, "backward");
          e.currentTarget.scrollLeft = 0;
        }}
        onBlur={() => finish(value)}
      />
    </div>
  );
}

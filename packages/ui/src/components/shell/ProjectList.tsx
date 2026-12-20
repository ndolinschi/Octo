import type { ProjectSummary } from "@octo/agent-client";
import { ChevronRight, Ellipsis, RefreshCw } from "lucide-react";
import { lazy, Suspense, useCallback, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS, NOW_ACTIVE_MS } from "../../lib/constants";
import { useNow, useScrollFade } from "../../lib/hooks";
import { useRowKeys } from "../../lib/hooksMore";
import { navigate } from "../../lib/route";
import { useRovingRows } from "../../lib/rovingRows";
import { computerSectionLabel, groupByComputer, parseClosedComputers } from "../../lib/sessions/computers";
import { jsonCodec, PREFS, usePersistentState } from "../../lib/storage";
import { useActivity } from "../../state/activity";
import { useAppBridge, useAppState } from "../../state/app";
import { useHost, type ConnectedComputer } from "../../state/host";
import { useNav } from "../../state/nav";
import { useOrchestrators } from "../../state/orchestrators";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { SkeletonList } from "../primitives/Skeleton";
import { ProjectItem } from "./ProjectItem";

// The sidebar's edge rides in this chunk, which the sidebar asks for at once: no second dynamic import in the entry (budget).
export { SidebarEdge } from "./SidebarEdge";

const Menu = lazy(() => import("../primitives/Menu").then((m) => ({ default: m.Menu })));
const DeleteProjectDialog = lazy(() => import("../shared/DeleteProjectDialog").then((m) => ({ default: m.DeleteProjectDialog })));
const closedComputersCodec = jsonCodec(parseClosedComputers);

type ProjectListMenu = { project: ProjectSummary; x: number; y: number } | { computer: ConnectedComputer; collapsed: boolean; x: number; y: number };

/**
 * The sidebar's "Projects" view (decision 96: a project row opens its default session; decision 23 before sessions): the
 * caption and one row per project. Its own chunk, asked for when the sidebar's module runs (the default view is the tree).
 */
export function ProjectList(props: { activeProjectId: string | null; unseen: ReadonlySet<string>; onPick(): void }) {
  const bridge = useAppBridge();
  const { projects, health } = useAppState();
  const host = useHost();
  const device = host.remoteDevice !== undefined;
  const computers = host.computers;
  const hasComputers = computers !== undefined && computers.length > 0;
  const activity = useActivity();
  const nav = useNav();
  const projectClockActive = useMemo(() => projects?.some((p) => p.status === "running") ?? false, [projects]);
  const now = useNow(projectClockActive, projectClockActive ? NOW_ACTIVE_MS : CLOCK_MINUTE_MS);
  const list = useRef<HTMLUListElement>(null);
  useScrollFade(list, "y");
  useRowKeys(list);
  useRovingRows(list);
  const [closedComputers, setClosedComputers] = usePersistentState(PREFS.sidebarComputersClosed, closedComputersCodec);
  const [menu, setMenu] = useState<ProjectListMenu | null>(null);
  const [deleting, setDeleting] = useState<ProjectSummary | null>(null);
  // Stable order (newest project first by creation), so rows never jump under the pointer as
  // activity changes `updated_at`; activity shows as the dot instead.
  const ordered = useMemo(() => {
    if (!projects) return null;
    return projects
      .map((p) => ({ p, ts: Date.parse(p.created_at) }))
      .sort((a, b) => b.ts - a.ts || a.p.id.localeCompare(b.p.id))
      .map((x) => x.p);
  }, [projects]);
  const orchestrators = useOrchestrators(projects);

  const openMenu = useCallback((project: ProjectSummary, e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    const x = "clientX" in e && e.clientX > 0 ? e.clientX : r.right;
    const y = "clientY" in e && e.clientY > 0 ? e.clientY : r.bottom;
    setMenu({ project, x, y });
  }, []);

  const menuItems = (project: ProjectSummary): MenuItem[] => [
    {
      id: "new",
      label: "New session",
      disabled: health !== "online",
      run: () => {
        void bridge.createSession(project.id, {}).then(
          ({ session }) => {
            activity.refreshSessions();
            if (project.id === props.activeProjectId && nav.workspace()) nav.workspace()?.openSession(session.id);
            else navigate(project.id, null, session.id);
            props.onPick();
          },
          () => undefined,
        );
      },
    },
    ...(!device
      ? [
          { id: "sep", separator: true as const },
          { id: "delete", label: "Delete project…", run: () => setDeleting(project) },
        ]
      : []),
  ];

  const computerMenuItems = (m: { computer: ConnectedComputer; collapsed: boolean }): MenuItem[] => {
    const items: MenuItem[] = [
      {
        id: "toggle",
        label: m.collapsed ? "Show" : "Hide",
        run: () => setClosedComputers((c) => ({ ...c, [m.computer.id]: !m.collapsed })),
      },
      ...(host.reconnectComputer ? [{ id: "reconnect", label: "Reconnect", run: () => host.reconnectComputer?.(m.computer.id) }] : []),
      ...(host.openHostSwitcher ? [{ id: "manage", label: "Manage computers…", run: () => host.openHostSwitcher?.() }] : []),
    ];
    if (host.disconnectComputer) {
      items.push({ id: "sep-disc", separator: true });
      items.push({
        id: "disconnect",
        label: `Disconnect ${m.computer.name}`,
        run: () => host.disconnectComputer?.(m.computer.id),
      });
    }
    return items;
  };

  const computerSections = useMemo(() => {
    if (!hasComputers) return [];
    const buckets = groupByComputer(ordered ?? [], computers, (p) => p.id, host.computerOfProject);
    return computers.map((comp) => ({
      computer: comp,
      collapsed: closedComputers[comp.id] === true,
      projects: buckets.get(comp.id) ?? [],
    }));
  }, [hasComputers, computers, ordered, host.computerOfProject, closedComputers]);

  return (
    <>
      {!hasComputers && (projects ? projects.length > 0 : health !== "offline") && (
        <SectionHeader line="sidebar" className="mt-4 mb-1 shrink-0">
          Projects
        </SectionHeader>
      )}
      <ul ref={list} className="min-h-0 flex-1 overflow-y-auto overscroll-contain fade-y">
        {!hasComputers && projects === null && health !== "offline" && <SkeletonList count={3} size="lg" twoLine />}
        {hasComputers
          ? computerSections.map((sec, idx) => {
              const comp = sec.computer;
              const showDot = computers.length > 1 || comp.status !== "online" || comp.offlineSnapshot != null;
              const statusTone =
                comp.status === "auth_error" || comp.status === "offline"
                  ? "err"
                  : comp.status === "reconnecting" || comp.offlineSnapshot != null
                    ? "warn"
                    : "ok";
              return (
                <li key={`comp-${comp.id}`} data-computer-section={comp.id} className="flex flex-col">
                  <SectionHeader
                    line="sidebar"
                    className={idx === 0 ? "mt-4 mb-1 shrink-0" : "mt-3 mb-1 shrink-0"}
                    aside={
                      <span className="flex shrink-0 items-center">
                        {(comp.status === "offline" || comp.status === "auth_error") && host.reconnectComputer && (
                          <IconButton icon={RefreshCw} size="xs" label={`Reconnect ${comp.name}`} onClick={() => host.reconnectComputer?.(comp.id)} />
                        )}
                        <IconButton
                          icon={Ellipsis}
                          size="xs"
                          label={`Actions for ${comp.name}`}
                          aria-haspopup="menu"
                          onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            setMenu({
                              computer: comp,
                              collapsed: sec.collapsed,
                              x: e.clientX > 0 ? e.clientX : r.right,
                              y: e.clientY > 0 ? e.clientY : r.bottom,
                            });
                          }}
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
                      <span className="min-w-0 truncate">{computerSectionLabel("projects", comp.name)}</span>
                    </span>
                  </SectionHeader>
                  {!sec.collapsed && (
                    <>
                      {projects === null && comp.status === "online" && <SkeletonList count={2} size="lg" twoLine />}
                      {comp.status === "auth_error" && sec.projects.length === 0 ? (
                        <ul className="flex flex-col">
                          <li>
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
                        </ul>
                      ) : comp.status === "offline" && sec.projects.length === 0 ? (
                        <ul className="flex flex-col">
                          <li>
                            <ListRow size="sm" tone="quiet" title="Offline · Tap to reconnect" onClick={() => host.reconnectComputer?.(comp.id)} />
                          </li>
                        </ul>
                      ) : sec.projects.length === 0 && projects !== null ? (
                        <ul className="flex flex-col">
                          <li>
                            <ListRow size="sm" tone="quiet" title="No projects yet" />
                          </li>
                        </ul>
                      ) : (
                        <ul className="flex flex-col">
                          {sec.projects.map((p) => (
                            <ProjectItem
                              key={p.id}
                              project={p}
                              active={p.id === props.activeProjectId}
                              unseen={props.unseen.has(p.id)}
                              state={orchestrators.get(p.id) ?? { kind: "idle", at: p.updated_at }}
                              onPick={props.onPick}
                              onOpenMenu={openMenu}
                              now={now}
                            />
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </li>
              );
            })
          : ordered?.map((p) => (
              <ProjectItem
                key={p.id}
                project={p}
                active={p.id === props.activeProjectId}
                unseen={props.unseen.has(p.id)}
                state={orchestrators.get(p.id) ?? { kind: "idle", at: p.updated_at }}
                onPick={props.onPick}
                onOpenMenu={openMenu}
                now={now}
              />
            ))}
      </ul>
      <Presence show={menu !== null}>
        {menu && (
          <Suspense fallback={null}>
            <Menu
              label={"computer" in menu ? `${menu.computer.name} actions` : `${menu.project.name} actions`}
              x={menu.x}
              y={menu.y}
              items={"computer" in menu ? computerMenuItems(menu) : menuItems(menu.project)}
              onClose={() => setMenu(null)}
            />
          </Suspense>
        )}
      </Presence>
      <Suspense fallback={null}>
        {deleting && <DeleteProjectDialog project={deleting} activeProjectId={props.activeProjectId} onClose={() => setDeleting(null)} />}
      </Suspense>
    </>
  );
}

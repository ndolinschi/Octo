import { Fragment, lazy, memo, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../../state/app";
import { BackdropProvider, type Backdrop } from "../primitives/backdrop";
import { StreakLayer } from "../primitives/StreakLayer";
import { STREAK_EMPTY } from "../../lib/streakPresets";
import { cn } from "../../lib/cn";
import { allTabs, focusedGroup, parseTab, type Group, type TabId } from "../../state/workspace/layout";
import { ProjectProvider, useProject } from "../../state/project";
import { PanelVisibleProvider } from "../../state/panelVisible";
import { initPanelHost, reconcilePanelHost } from "../../state/workspace/panelHost";
import { useWorkspace } from "../../state/workspace/WorkspaceProvider";
import { panelClass } from "../shell/Panel";
import { useIsDragging } from "./drag";
import { GroupProvider } from "../../state/workspace/group";
import { domId } from "../../state/workspace/ids";
import { TabStrip } from "./TabStrip";
import { TabView } from "./TabView";
import { useShell } from "../../state/shell";
import { controlsWidth, IOS_CONTROLS_WIDTH, useChrome } from "../../state/chrome";
import { DRAWER_QUERY } from "../../lib/constants";
import { useMediaQuery } from "../../lib/hooks";

/** The resize handle between groups loads when a second group exists; until then its 8px gap is an empty box, so nothing moves. */
const Divider = lazy(() => import("./Divider"));

/** Sidebar steps aside and Esc restores, only while a group is maximised (decision 78). */
const MaximiseEffects = lazy(() => import("./MaximiseEffects"));

/** Drag indicator overlay loads when a tab drag starts (warmed after first paint). */
const DragLayer = lazy(() => import("./DragLayer").then((m) => ({ default: m.DragLayer })));

const SIDES: readonly [string, string, string] = ["Left", "Middle", "Right"];

function groupName(index: number, count: number): string {
  if (count === 1) return "Panels";
  if (index === 0) return SIDES[0];
  return index === count - 1 ? SIDES[2] : count > 3 ? `Middle ${index}` : SIDES[1];
}

/** The area right of the sidebar: tab groups in one row with resize dividers between them and persistent mounted panels. */
export function Dock() {
  const ws = useWorkspace();
  const dragging = useIsDragging();
  const ref = useRef<HTMLDivElement>(null);
  const { setDockWidth, focusGroup } = ws;

  const sections = useRef(new Map<string, HTMLElement>());
  const panelEls = useRef(new Map<string, HTMLElement>());
  const roRef = useRef<ResizeObserver | null>(null);

  const syncPanelRects = useCallback(() => {
    const root = ref.current;
    if (!root) return;
    const rr = root.getBoundingClientRect();
    const updates: { el: HTMLElement; left: number; top: number; width: number; height: number }[] = [];
    for (const panelEl of panelEls.current.values()) {
      if (panelEl.hidden) continue;
      const gid = panelEl.dataset.panelGroup;
      const body = gid ? sections.current.get(gid)?.querySelector<HTMLElement>("[data-dock-body]") : null;
      if (!body) continue;
      const r = body.getBoundingClientRect();
      updates.push({ el: panelEl, left: r.left - rr.left, top: r.top - rr.top, width: r.width, height: r.height });
    }
    for (const u of updates) {
      u.el.style.left = `${u.left}px`;
      u.el.style.top = `${u.top}px`;
      u.el.style.width = `${u.width}px`;
      u.el.style.height = `${u.height}px`;
    }
  }, []);

  // Measured before the first paint (decision 99): a project shown for the first time is laid out at its width at once.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setDockWidth(el.clientWidth);
    let raf = 0;
    let pendingWidth = el.clientWidth;
    const ro = new ResizeObserver((entries) => {
      syncPanelRects();
      const rootEntry = entries.find((e) => e.target === el);
      if (!rootEntry) return;
      pendingWidth = Math.round(rootEntry.contentRect.width);
      if (raf === 0) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          setDockWidth(pendingWidth);
        });
      }
    });
    roRef.current = ro;
    ro.observe(el);
    for (const s of sections.current.values()) ro.observe(s);
    syncPanelRects();
    return () => {
      roRef.current = null;
      if (raf !== 0) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [setDockWidth, syncPanelRects]);

  // A divider drag shows the new widths on the groups' own elements, one write per frame, and changes the layout once on release.
  const preview = useCallback(
    (sized: readonly Group[]) => {
      for (const g of sized) {
        const el = sections.current.get(g.id);
        if (el) el.style.flex = groupFlex(g.size);
      }
      syncPanelRects();
    },
    [syncPanelRects],
  );
  const register = useCallback(
    (id: string, el: HTMLElement | null) => {
      const prev = sections.current.get(id);
      if (prev && prev !== el) roRef.current?.unobserve(prev);
      if (el) {
        sections.current.set(id, el);
        roRef.current?.observe(el);
        syncPanelRects();
      } else sections.current.delete(id);
    },
    [syncPanelRects],
  );
  const registerPanel = useCallback(
    (key: string, el: HTMLElement | null) => {
      if (el) {
        panelEls.current.set(key, el);
        syncPanelRects();
      } else panelEls.current.delete(key);
    },
    [syncPanelRects],
  );

  const [backdrops, setBackdrops] = useState<ReadonlySet<string>>(() => new Set());
  const backdrop = useMemo<Backdrop>(
    () => ({
      set: (tab, on) =>
        setBackdrops((cur) => {
          if (cur.has(tab) === on) return cur;
          const next = new Set(cur);
          if (on) next.add(tab);
          else next.delete(tab);
          return next;
        }),
    }),
    [],
  );

  const { groups } = ws.layout;
  const [host, setHost] = useState(() => initPanelHost(groups));
  const panels = reconcilePanelHost(host, groups);
  if (panels !== host) setHost(panels);

  useLayoutEffect(syncPanelRects, [ws.layout, ws.narrow, ws.maximised, panels.entries, syncPanelRects]);

  const groupById = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const narrowActive = ws.narrow ? focusedGroup(ws.layout).active : null;

  return (
    <div ref={ref} className="relative flex min-h-0 min-w-0 flex-1">
      <div aria-hidden data-drag-region className="absolute inset-x-0 top-0 h-bar phone:hidden" />
      {groups.map((g, i) => {
        const before = groups[i - 1];
        const alone = ws.narrow || ws.maximised !== null;
        return (
          <Fragment key={g.id}>
            {before && !alone && (
              <Suspense fallback={<div className="mt-bar w-gutter shrink-0" />}>
                <Divider index={i - 1} value={before.size} preview={preview} />
              </Suspense>
            )}
            <GroupView
              group={g}
              name={groupName(i, groups.length)}
              first={i === 0 || alone}
              last={i === groups.length - 1 || alone}
              maximised={ws.maximised === g.id}
              stepAside={ws.maximised !== null && ws.maximised !== g.id}
              hasBackdrop={backdrops.has(narrowActive ?? g.active)}
              register={register}
            />
          </Fragment>
        );
      })}
      {/* Persistent Dock-level panel host: mounted tabs keep permanent React keys and DOM positions across reorders,
          cross-group moves, and splits so iframes (BrowserTab), terminals, Monaco editors, and chats never remount or reload. */}
      <BackdropProvider value={backdrop}>
        <DockPanels
          entries={panels.entries}
          groupById={groupById}
          narrow={ws.narrow}
          focused={ws.layout.focused}
          maximised={ws.maximised}
          onFocusGroup={focusGroup}
          registerPanel={registerPanel}
        />
      </BackdropProvider>
      {ws.maximised !== null && (
        <Suspense fallback={null}>
          <MaximiseEffects />
        </Suspense>
      )}
      {dragging && (
        <Suspense fallback={null}>
          <DragLayer />
        </Suspense>
      )}
    </div>
  );
}

const groupFlex = (size: number) => `${size} 1 0px`;

function DockPanels(props: {
  entries: readonly { key: string; groupId: string; tab: TabId }[];
  groupById: Map<string, Group>;
  narrow: boolean;
  focused: string;
  maximised: string | null;
  onFocusGroup(id: string): void;
  registerPanel(key: string, el: HTMLElement | null): void;
}) {
  const { projectId } = useProject();
  const isExternalBotChat = (tab: TabId) => {
    if (projectId === "__bots__") return false;
    const ref = parseTab(tab);
    return ref?.kind === "bot" && !ref.section;
  };
  const renderEntry = (entry: { key: string; groupId: string; tab: TabId }) => {
    const g = props.groupById.get(entry.groupId);
    if (!g) return null;
    const groupHidden = (props.narrow && g.id !== props.focused) || (props.maximised !== null && props.maximised !== g.id);
    return (
      <DockPanel
        key={entry.key}
        panelKey={entry.key}
        group={g}
        tab={entry.tab}
        hidden={groupHidden || entry.tab !== g.active}
        onFocusGroup={props.onFocusGroup}
        registerPanel={props.registerPanel}
      />
    );
  };
  const regular: { key: string; groupId: string; tab: TabId }[] = [];
  const externalBots: { key: string; groupId: string; tab: TabId }[] = [];
  for (const entry of props.entries) {
    if (isExternalBotChat(entry.tab)) externalBots.push(entry);
    else regular.push(entry);
  }
  return (
    <>
      {regular.map(renderEntry)}
      {externalBots.length > 0 && <ProjectProvider projectId="__bots__">{externalBots.map(renderEntry)}</ProjectProvider>}
    </>
  );
}

const DockPanel = memo(function DockPanel(props: {
  panelKey: string;
  group: Group;
  tab: TabId;
  hidden: boolean;
  onFocusGroup: (id: string) => void;
  registerPanel: (key: string, el: HTMLElement | null) => void;
}) {
  const { panelKey, group, tab, hidden, onFocusGroup, registerPanel } = props;
  const panelRef = useCallback((el: HTMLElement | null) => registerPanel(panelKey, el), [registerPanel, panelKey]);
  const focus = useCallback(() => onFocusGroup(group.id), [onFocusGroup, group.id]);
  return (
    <div
      ref={panelRef}
      id={`${domId(tab)}-panel`}
      role="tabpanel"
      tabIndex={-1}
      aria-labelledby={`${domId(tab)}-tab`}
      data-panel-group={group.id}
      hidden={hidden}
      onPointerDownCapture={focus}
      onFocusCapture={focus}
      className="absolute flex flex-col overflow-clip rounded-[calc(var(--radius-xl)-1px)] focus:outline-none focus-visible:shadow-none max-sm:rounded-none phone:rounded-none"
    >
      <PanelVisibleProvider visible={!hidden}>
        <GroupProvider group={group}>
          <TabView tab={tab} />
        </GroupProvider>
      </PanelVisibleProvider>
    </div>
  );
});

/** `maximised`: this group has the whole dock; `stepAside`: another one has (hidden, not unmounted: scroll, drafts and widths stay). */
const GroupView = memo(function GroupView(props: {
  group: Group;
  name: string;
  first: boolean;
  last: boolean;
  maximised: boolean;
  stepAside: boolean;
  hasBackdrop: boolean;
  register: (id: string, el: HTMLElement | null) => void;
}) {
  const { group, name, first, last, maximised, stepAside, hasBackdrop, register } = props;
  const sectionRef = useCallback((el: HTMLElement | null) => register(group.id, el), [register, group.id]);
  const ws = useWorkspace();
  const { sidebarOpen } = useShell();
  // Round 3: narrow — in drawer mode the sidebar floats over the page, so the window buttons stay over the first strip whether or not the drawer is open.
  const drawer = useMediaQuery(DRAWER_QUERY);
  const { insetStart } = useChrome();
  const focused = group.id === ws.layout.focused;
  const narrow = ws.narrow;
  const activeNarrowGroup = focusedGroup(ws.layout).id === group.id;
  const hidden = (narrow && !focused) || stepAside;
  const showStrip = !narrow || activeNarrowGroup;
  const strip = narrow ? { tabs: allTabs(ws.layout), active: focusedGroup(ws.layout).active } : { tabs: group.tabs, active: group.active };
  const { theme, backdrop: appBackdrop, shell } = useApp();

  return (
    <section
      data-dock-group={group.id}
      aria-label={narrow ? "Panels" : name === "Panels" ? name : `${name} panel`}
      hidden={hidden}
      ref={sectionRef}
      style={narrow ? undefined : maximised ? { flex: "1 1 0px", minWidth: 0 } : { flex: groupFlex(group.size), minWidth: ws.floorOf(group.id) }}
      onPointerDownCapture={() => ws.focusGroup(group.id)}
      onFocusCapture={() => ws.focusGroup(group.id)}
      className={cn("flex min-h-0 min-w-0 flex-col overflow-clip contain-inline-size", narrow && "flex-1")}
    >
      {showStrip && (
        <TabStrip
          label={narrow || name === "Panels" ? "Tabs" : `${name} panel tabs`}
          groupId={group.id}
          tabs={strip.tabs}
          active={strip.active}
          focused={focused}
          last={narrow || last}
          maximised={maximised}
          startInset={first && (drawer || !sidebarOpen) ? (shell === "ios" ? IOS_CONTROLS_WIDTH : controlsWidth(insetStart)) : 0}
        />
      )}
      <div data-dock-frame className={cn(panelClass, "relative flex-1")}>
        {hasBackdrop && appBackdrop !== "off" && <StreakLayer preset={STREAK_EMPTY} theme={theme} mono={appBackdrop === "mono"} />}
        <div data-dock-body className="relative min-h-0 flex-1" />
      </div>
    </section>
  );
});

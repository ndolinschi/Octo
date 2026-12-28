import { House, Laptop, Plus, Search, Settings, StickyNote, type LucideIcon } from "lucide-react";
import { navigate } from "../../lib/route";
import { Glyph } from "../primitives/Glyph";
import { lazy, Suspense, useRef, type ReactNode } from "react";
import { useApp } from "../../state/app";
import { MOD_LABEL as MOD } from "../../lib/keys";
import { ListRow } from "../primitives/ListRow";
import { SkeletonList } from "../primitives/Skeleton";
import { PluginSlot } from "../shared/PluginSlot";
import { usePhone } from "../../lib/phone";
import { useHost } from "../../state/host";

/** The "Projects" view's list: its own chunk, asked for at once (decision 96: the default view is the tree, `SessionTree`). */
const listChunk = import("./ProjectList").catch(() => undefined);
const list = () => listChunk.then((m) => m ?? import("./ProjectList"));
const ProjectList = lazy(() => list().then((m) => ({ default: m.ProjectList })));
/** The edge's resize handle and the stored width (item 3), from the same chunk, which loads before the projects arrive. */
const SidebarEdge = lazy(() => list().then((m) => ({ default: m.SidebarEdge })));

/** A nav row (decision 90): a 32px `ListRow` with its glyph, label and, when it has one, the key hint. */
/** `warm`: the lazy surface the row opens, warmed on hover, focus or press (`lib/warm`). */
function NavRow(props: {
  icon: LucideIcon;
  label: string;
  onClick(): void;
  disabled?: boolean;
  meta?: string;
  shortcut?: { hint: string; keys: string };
  current?: boolean;
  warm?: string;
}) {
  return (
    <ListRow
      size="md"
      leading={<Glyph icon={props.icon} size={16} className="text-fg-2" />}
      title={props.label}
      meta={props.meta ?? props.shortcut?.hint}
      selected={props.current === true}
      disabled={props.disabled === true}
      onClick={props.onClick}
      data-warm={props.warm}
    />
  );
}

/**
 * The sidebar is a borderless card on the window: 8px gutter to the window and to the first panel, 8px
 * inset to its rows (the panels' rule). Its header sits on the panels' tab-strip line.
 */
export function Sidebar(props: {
  activeProjectId: string | null;
  /** Home is showing (no project open). */
  home: boolean;
  /** Projects with activity the user has not seen (see `useUnseen`). */
  unseen: Set<string>;
  onNewProject(): void;
  onSearch(): void;
  onSettings(): void;
  /** A project row was picked (closes the drawer). */
  onPick(): void;
  /** Decision 96: in place of the project list, the tree of projects and sessions (or the flat sessions list). */
  tree?: ReactNode;
  /** Optional Bots section passed in from AppShell so `shell` never imports `components/bots`. */
  bots?: ReactNode;
}) {
  const { projects, health, shell } = useApp();
  const ios = shell === "ios";
  const canCreate = health === "online";
  const phone = usePhone();
  // Remote access: a device never creates a project (local only, and it needs the computer's folder dialog).
  const host = useHost();
  const device = host.remoteDevice !== undefined;
  const nav = useRef<HTMLElement>(null);

  return (
    <nav
      ref={nav}
      aria-label="Projects"
      className="relative flex h-full w-sidebar shrink-0 flex-col bg-window pl-gutter [--row-surface:var(--octo-window)] phone:min-h-0 phone:w-full phone:flex-1 phone:bg-transparent phone:pl-0"
    >
      {!phone && !ios && (
        <Suspense fallback={null}>
          <SidebarEdge nav={nav} />
        </Suspense>
      )}
      <div className="flex min-h-0 flex-1 flex-col p-pane">
        <div className="flex shrink-0 flex-col">
          <NavRow
            icon={House}
            label="Home"
            onClick={() => {
              navigate(null);
              props.onPick();
            }}
            current={props.home}
            disabled={!projects?.length}
          />
          <NavRow
            icon={Search}
            label="Search"
            warm="palette"
            onClick={props.onSearch}
            {...(phone || ios ? {} : { shortcut: { hint: `${MOD}K`, keys: "Control+K Meta+K" } })}
          />
          {!device && <NavRow icon={Plus} label="New project" warm="project-dialog" onClick={props.onNewProject} disabled={!canCreate} />}
        </div>

        {props.bots && <div className="flex max-h-[45%] min-h-0 shrink-0 flex-col empty:hidden has-[>:empty]:hidden">{props.bots}</div>}

        <div className="flex max-h-[35%] min-h-0 shrink-0 flex-col empty:hidden has-[>:empty]:hidden">
          <PluginSlot name="sidebar.section" context={{ slot: "sidebar.section", projectId: props.activeProjectId }} />
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {props.tree ?? (
            <Suspense fallback={<SkeletonList count={3} size="lg" twoLine className="mt-4" />}>
              <ProjectList activeProjectId={props.activeProjectId} unseen={props.unseen} onPick={props.onPick} />
            </Suspense>
          )}
        </div>

        <div className="relative mt-2 shrink-0 border-t border-line pt-2">
          {phone && host.openLocalDrawer && (
            <NavRow
              icon={StickyNote}
              label="On this device"
              onClick={() => {
                props.onPick();
                host.openLocalDrawer?.();
              }}
            />
          )}
          {(phone || ios) && host.openHostSwitcher && (
            <NavRow
              icon={Laptop}
              label={host.computers ? "Computers" : "Laptops"}
              {...(host.computers && host.computers.length > 0 ? { meta: String(host.computers.length) } : {})}
              onClick={() => {
                props.onPick();
                host.openHostSwitcher?.();
              }}
            />
          )}
          <NavRow icon={Settings} label="Settings" warm="settings" onClick={props.onSettings} />
        </div>
      </div>
    </nav>
  );
}

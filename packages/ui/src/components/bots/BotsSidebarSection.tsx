import type { Bot } from "@octo/agent-client";
import { ChevronDown, ChevronUp, Ellipsis, Plus } from "lucide-react";
import { lazy, Suspense, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { errorMessage } from "../../lib/format";
import { usePhone } from "../../lib/phone";
import { botHref, navigateToBot } from "../../lib/route";
import type { GlyphState } from "../../lib/stateGlyph";
import { BotsProvider, useOptionalBots } from "../../state/bots";
import { useNav } from "../../state/nav";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { EmptyState } from "../primitives/EmptyState";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Menu, type MenuItem } from "../primitives/Menu";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SkeletonList } from "../primitives/Skeleton";
import { StateGlyph } from "../primitives/StateGlyph";

const BotEditorSheet = lazy(() => import("../shared/BotEditorSheet").then((m) => ({ default: m.BotEditorSheet })));

const DEFAULT_VISIBLE = 5;

function activityTime(bot: Bot): number {
  if (!bot.last_activity_at) return 0;
  const parsed = Date.parse(bot.last_activity_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Hub bot first, then pinned bots, then remaining bots by recent activity and name. */
function sortSidebarBots(bots: readonly Bot[]): Bot[] {
  return bots
    .filter((b) => b.enabled && !b.hidden)
    .sort((a, b) => {
      const hubDiff = (a.role === "hub" ? 0 : 1) - (b.role === "hub" ? 0 : 1);
      if (hubDiff !== 0) return hubDiff;
      const pinDiff = (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1);
      if (pinDiff !== 0) return pinDiff;
      const timeDiff = activityTime(b) - activityTime(a);
      if (timeDiff !== 0) return timeDiff;
      return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    });
}

function botGlyph(bot: Bot): GlyphState {
  if (bot.state === "working") return "working";
  if (bot.state === "waiting" || bot.needs_you) return "needs";
  if (bot.state === "failed") return "failed";
  if (bot.state === "queued") return "queued";
  if (bot.state === "stopped") return "stopped";
  return "idle";
}

export type BotsSidebarSectionProps = {
  activeBotId: string | null;
  onPick(): void;
};

/**
 * Monochrome sidebar Bots section matching `SessionTree.tsx` pixel-for-pixel:
 * `data-side-caption` header with a quiet `+` button opening `BotEditorSheet` directly,
 * `ListRow size="sm"` rows with `StateGlyph`, and hover/context `⋯` menu.
 */
export function BotsSidebarSection(props: BotsSidebarSectionProps) {
  const ctx = useOptionalBots();
  const nav = useNav();
  const phone = usePhone();
  const [expanded, setExpanded] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingBot, setEditingBot] = useState<Bot | null>(null);
  const [deletingBot, setDeletingBot] = useState<Bot | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [menu, setMenu] = useState<{ bot: Bot; x: number; y: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const bots = ctx?.state.bots;
  const visibleBots = useMemo(() => (bots ? sortSidebarBots(bots) : []), [bots]);

  if (!ctx?.available) return null;
  if (ctx.state.settings?.enabled === false) return null;
  if (ctx.state.settings === null && ctx.state.bots.length === 0) return null;

  const hasMore = visibleBots.length > DEFAULT_VISIBLE;
  const shownBots = expanded || !hasMore ? visibleBots : visibleBots.slice(0, DEFAULT_VISIBLE);

  const openMenu = (bot: Bot, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const x = e.type === "contextmenu" ? e.clientX : rect.left;
    const y = e.type === "contextmenu" ? e.clientY : rect.bottom + 4;
    setMenu({ bot, x, y });
  };

  const openInTab = (bot: Bot) => {
    const ws = nav.workspace();
    if (ws?.openBot) ws.openBot(bot.id);
    else navigateToBot(bot.id);
    props.onPick();
  };

  const runAction = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const menuItems = (bot: Bot): MenuItem[] => [
    { id: "open-tab", label: "Open in new tab", run: () => openInTab(bot) },
    {
      id: "edit",
      label: "Edit bot…",
      run: () => {
        setEditingBot(bot);
        setEditorOpen(true);
      },
    },
    {
      id: "pin",
      label: bot.pinned ? "Unpin" : "Pin",
      run: () => void runAction(() => ctx.updateBot(bot.id, { pinned: !bot.pinned })),
    },
    ...(bot.state === "working"
      ? [
          {
            id: "stop",
            label: "Stop",
            run: () => void runAction(() => ctx.stopBot(bot.id)),
          },
        ]
      : []),
    { id: "sep-delete", separator: true },
    {
      id: "delete",
      label: "Delete…",
      disabled: bot.state === "working",
      run: () => setDeletingBot(bot),
    },
  ];

  const handleConfirmDelete = async () => {
    if (!deletingBot) return;
    setDeleting(true);
    setError(null);
    try {
      const targetId = deletingBot.id;
      await ctx.deleteBot(targetId);
      setDeletingBot(null);
      if (props.activeBotId === targetId) navigateToBot(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <section data-sidebar-bots aria-label="Bots" className="flex shrink-0 flex-col">
      <div data-side-caption className="mb-1 flex h-5 shrink-0 items-center pr-0.5 pl-2">
        <h2 className="text-xs text-fg-3">Bots</h2>
        <IconButton
          icon={Plus}
          size="xs"
          label="New bot"
          className="-my-0.5 ml-auto"
          onClick={() => {
            setEditingBot(null);
            setEditorOpen(true);
          }}
        />
      </div>
      {error && (
        <Notice tone="error" className="px-2 pb-1">
          {error}
        </Notice>
      )}
      {shownBots.length === 0 ? (
        <ListRow
          size="sm"
          tone="quiet"
          leading={<Glyph icon={Plus} size={14} className="text-fg-3" />}
          title="New bot"
          onClick={() => {
            setEditingBot(null);
            setEditorOpen(true);
          }}
        />
      ) : (
        <ul className="flex flex-col">
          {shownBots.map((bot) => {
            const selected = props.activeBotId === bot.id;
            return (
              <li key={bot.id} role="none" data-tree-row className="group/r relative" onContextMenu={(e) => openMenu(bot, e)}>
                <ListRow
                  size="sm"
                  tone={selected ? "default" : "quiet"}
                  selected={selected}
                  data-bot-row={bot.id}
                  href={botHref(bot.id)}
                  leading={<StateGlyph state={botGlyph(bot)} size={12} box={16} label />}
                  title={bot.name}
                  tip={bot.charter ? `${bot.name} — ${bot.charter}` : bot.name}
                  onClick={(e) => {
                    if ((e.metaKey || e.ctrlKey) && nav.workspace()?.openBot) {
                      e.preventDefault();
                      nav.workspace()?.openBot?.(bot.id);
                      props.onPick();
                      return;
                    }
                    props.onPick();
                  }}
                />
                <span data-tree-actions role="none" className="absolute top-0.5 right-1 touch:top-2">
                  <IconButton
                    icon={Ellipsis}
                    size={phone ? "lg" : "xs"}
                    tabIndex={-1}
                    aria-hidden="true"
                    label={`Actions for ${bot.name}`}
                    aria-haspopup="menu"
                    onClick={(e) => openMenu(bot, e)}
                  />
                </span>
              </li>
            );
          })}
          {hasMore && (
            <li>
              <ListRow
                size="sm"
                tone="quiet"
                expanded={expanded}
                leading={<Glyph icon={expanded ? ChevronUp : ChevronDown} size={14} className="text-fg-3" />}
                title={expanded ? "Show less" : "Show more"}
                onClick={() => setExpanded((v) => !v)}
              />
            </li>
          )}
        </ul>
      )}

      <Presence show={menu !== null}>
        {menu && <Menu label={`Actions for ${menu.bot.name}`} x={menu.x} y={menu.y} items={menuItems(menu.bot)} onClose={() => setMenu(null)} />}
      </Presence>

      {editorOpen && (
        <Suspense fallback={null}>
          <BotEditorSheet
            open={editorOpen}
            bot={editingBot}
            onClose={() => {
              setEditorOpen(false);
              setEditingBot(null);
            }}
            onSaved={(saved) => {
              setEditorOpen(false);
              setEditingBot(null);
              navigateToBot(saved.id);
              props.onPick();
            }}
          />
        </Suspense>
      )}

      <Presence show={deletingBot !== null}>
        {deletingBot && (
          <Dialog
            title={`Delete ${deletingBot.name}?`}
            description="This removes the bot, its routines, and its library index."
            onClose={() => setDeletingBot(null)}
            footer={
              <>
                <Button variant="quiet" size="sm" onClick={() => setDeletingBot(null)}>
                  Cancel
                </Button>
                <Button variant="danger" size="sm" loading={deleting} onClick={() => void handleConfirmDelete()}>
                  Delete bot
                </Button>
              </>
            }
          >
            {deletingBot.state === "working" && <Notice tone="warn">Stop this bot before deleting it.</Notice>}
          </Dialog>
        )}
      </Presence>
    </section>
  );
}

/**
 * Resolves `#/bots` and `#/bots/<botId>` routes into the native Octo `ProjectWorkspace`
 * for the `__bots__` host project on that bot's `session_id` (or a quiet monochrome empty state if 0 bots exist).
 */
export function BotRouteWorkspace(props: {
  botId: string | null;
  onOpenSettings(): void;
  renderCard(children: ReactNode): ReactNode;
  renderWorkspace(hostProjectId: string, sessionId: string): ReactNode;
}) {
  const bots = useOptionalBots();
  const [creating, setCreating] = useState(false);

  if (!bots || (bots.loading && bots.state.bots.length === 0)) {
    return props.renderCard(
      <div className="p-4">
        <SkeletonList count={4} size="md" />
      </div>,
    );
  }

  const list = bots.state.bots;
  const activeBot =
    (props.botId ? list.find((b) => b.id === props.botId || b.slug === props.botId) : undefined) ??
    list.find((b) => b.role === "hub" && b.enabled && !b.hidden) ??
    list.find((b) => b.enabled && !b.hidden) ??
    list[0];

  if (!activeBot) {
    return (
      <>
        {props.renderCard(
          <EmptyState
            title="No bots yet"
            actions={
              <>
                <Button variant="primary" size="sm" icon={Plus} onClick={() => setCreating(true)}>
                  New bot
                </Button>
                <Button variant="quiet" size="sm" onClick={props.onOpenSettings}>
                  Bot settings
                </Button>
              </>
            }
          >
            Create a persistent teammate with its own conversation thread, routines, and library.
          </EmptyState>,
        )}
        {creating && (
          <Suspense fallback={null}>
            <BotEditorSheet
              open={creating}
              onClose={() => setCreating(false)}
              onSaved={(saved) => {
                setCreating(false);
                navigateToBot(saved.id);
              }}
            />
          </Suspense>
        )}
      </>
    );
  }

  const hostProjectId = activeBot.host_project_id || bots.state.hostProjectId || "__bots__";
  return props.renderWorkspace(hostProjectId, activeBot.session_id);
}

/**
 * Lazy-mounted provider host: keeps `BotsProvider` and portal plumbing out of the entry bundle while
 * providing one shared Bots context to `BotsSidebarSection`, `SettingsPage`, and Dock tabs via the shared store.
 */
export function BotsHost(props: {
  activeBotId: string | null;
  onPick(): void;
  inlineSlot: HTMLDivElement | null;
  drawerSlot: HTMLDivElement | null;
  settingsSlot: HTMLDivElement | null;
  settingsNode: ReactNode;
}) {
  return (
    <BotsProvider>
      {props.settingsSlot && props.settingsNode ? createPortal(props.settingsNode, props.settingsSlot) : null}
      {props.inlineSlot ? createPortal(<BotsSidebarSection activeBotId={props.activeBotId} onPick={props.onPick} />, props.inlineSlot) : null}
      {props.drawerSlot ? createPortal(<BotsSidebarSection activeBotId={props.activeBotId} onPick={props.onPick} />, props.drawerSlot) : null}
    </BotsProvider>
  );
}

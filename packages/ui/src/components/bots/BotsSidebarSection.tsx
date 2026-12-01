import type { Bot } from "@octo/agent-client";
import { ChevronDown, ChevronUp, Ellipsis, Plus } from "lucide-react";
import { lazy, memo, Suspense, useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { errorMessage } from "../../lib/format";
import { usePhone } from "../../lib/phone";
import { afterBotDeleted, botHref, navigateToBot } from "../../lib/route";
import { useApp } from "../../state/app";
import { botGlyphState, BotsProvider, sortBots, useOptionalBots } from "../../state/bots";
import { registerBotAvatarRenderer, registerBotSectionMeta } from "../../state/botTabs";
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
import { SectionHeader } from "../primitives/SectionHeader";
import { SkeletonList } from "../primitives/Skeleton";
import { BotAvatar } from "../shared/BotAvatar";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";

// Register lazy avatar renderer and section glyphs into botTabs so dock Tab/tabInfo stay lightweight in the entry chunk.
registerBotAvatarRenderer((p) => <BotAvatar icon={p.icon} color={p.color} size={p.size} glyph={p.glyph} />);
registerBotSectionMeta(BOT_SECTION_TABS);

const BotEditorSheet = lazy(() => import("../shared/BotEditorSheet").then((m) => ({ default: m.BotEditorSheet })));

const DEFAULT_VISIBLE = 5;

export type BotsSidebarSectionProps = {
  activeBotId: string | null;
  botRouteActive?: boolean | undefined;
  onPick(): void;
};

/**
 * Sidebar Bots section matching `SessionTree.tsx` row geometry:
 * `SectionHeader` with a quiet `+` button opening `BotEditorSheet` directly,
 * `ListRow size="sm"` rows with `BotAvatar`, and `ListRow` `trailing` `⋯` / context / keyboard menu.
 */
export const BotsSidebarSection = memo(function BotsSidebarSection(props: BotsSidebarSectionProps) {
  const { health } = useApp();
  const ctx = useOptionalBots();
  const nav = useNav();
  const phone = usePhone();
  const [expanded, setExpanded] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMounted, setEditorMounted] = useState(false);
  const [deletingBot, setDeletingBot] = useState<Bot | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [menu, setMenu] = useState<{ bot: Bot; x: number; y: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openEditor = () => {
    setEditorMounted(true);
    setEditorOpen(true);
  };

  const bots = ctx?.state.bots;
  const visibleBots = useMemo(() => (bots ? sortBots(bots.filter((b) => b.enabled && !b.hidden)) : []), [bots]);

  if (!ctx?.available) return null;
  if (ctx.state.settings?.enabled === false) return null;
  if (ctx.state.settings === null && ctx.state.bots.length === 0) return null;

  const effectiveActiveBotId = props.activeBotId ?? (props.botRouteActive ? (visibleBots[0]?.id ?? null) : null);
  const hasMore = visibleBots.length > DEFAULT_VISIBLE;
  const shownBots = expanded || !hasMore ? visibleBots : visibleBots.slice(0, DEFAULT_VISIBLE);

  const openMenu = (bot: Bot, e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const isCtx = e.type === "contextmenu" && "clientX" in e;
    const x = isCtx ? e.clientX : rect.left;
    const y = isCtx ? e.clientY : rect.bottom + 4;
    setMenu({ bot, x, y });
  };

  const openInTab = (bot: Bot, section?: "config" | "routines" | "library") => {
    const ws = nav.workspace();
    if (ws?.openBot) {
      ws.openBot(bot.id, section);
    } else {
      if (section) nav.requestBotSection(bot.id, section);
      navigateToBot(bot.id);
    }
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
    { id: "config", label: "Config", run: () => openInTab(bot, "config") },
    { id: "routines", label: "Routines", run: () => openInTab(bot, "routines") },
    { id: "library", label: "Library", run: () => openInTab(bot, "library") },
    { id: "sep-pin", separator: true },
    {
      id: "pin",
      label: bot.pinned ? "Unpin" : "Pin",
      run: () => void runAction(() => ctx.updateBot(bot.id, { pinned: !bot.pinned })),
    },
    ...(bot.state === "working" || bot.state === "waiting"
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
      disabled: bot.state === "working" || bot.state === "waiting",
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
      afterBotDeleted(targetId, nav.workspace()?.closeBotTabs);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  };

  const offline = health !== "online";

  return (
    <section data-sidebar-bots aria-label="Bots" className="flex shrink-0 flex-col">
      <SectionHeader
        inset
        line="tight"
        className="mt-4 mb-1 shrink-0"
        aside={<IconButton icon={Plus} size="xs" label="New bot" disabled={offline} onClick={openEditor} />}
      >
        Bots
      </SectionHeader>
      {error && (
        <Notice tone="error" className="px-2 pb-1">
          {error}
        </Notice>
      )}
      {shownBots.length === 0 ? (
        <ListRow
          size="sm"
          tone="quiet"
          disabled={offline}
          leading={<Glyph icon={Plus} size={14} className="text-fg-3" />}
          title="New bot"
          onClick={openEditor}
        />
      ) : (
        <ul className="flex flex-col">
          {shownBots.map((bot) => {
            const selected = effectiveActiveBotId === bot.id || effectiveActiveBotId === bot.slug;
            return (
              <li
                key={bot.id}
                onContextMenu={(e) => openMenu(bot, e)}
                onKeyDown={(e) => {
                  if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                    openMenu(bot, e);
                  }
                }}
              >
                <ListRow
                  size="sm"
                  tone={selected ? "default" : "quiet"}
                  selected={selected}
                  data-bot-row={bot.id}
                  href={botHref(bot.id)}
                  aria-haspopup="menu"
                  leading={
                    <BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} size={16} glyph={botGlyphState(bot) === "idle" ? null : botGlyphState(bot)} />
                  }
                  title={bot.name}
                  tip={bot.charter ? `${bot.name} — ${bot.charter}` : bot.name}
                  trailing={
                    <IconButton
                      icon={Ellipsis}
                      size={phone ? "lg" : "xs"}
                      tabIndex={-1}
                      aria-hidden="true"
                      label={`Actions for ${bot.name}`}
                      aria-haspopup="menu"
                      onClick={(e) => openMenu(bot, e)}
                    />
                  }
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

      {editorMounted && (
        <Suspense fallback={null}>
          <BotEditorSheet
            open={editorOpen}
            bot={null}
            onClose={() => setEditorOpen(false)}
            onSaved={(saved) => {
              setEditorOpen(false);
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
                <Button variant="quiet" onClick={() => setDeletingBot(null)}>
                  Cancel
                </Button>
                <Button variant="danger" autoFocus loading={deleting} onClick={() => void handleConfirmDelete()}>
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
});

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
  const [creatingMounted, setCreatingMounted] = useState(false);

  const openCreate = () => {
    setCreatingMounted(true);
    setCreating(true);
  };

  const list = bots?.state.bots;
  const requested = props.botId && list ? list.find((b) => b.id === props.botId || b.slug === props.botId) : undefined;
  const activeBot = useMemo(() => {
    if (requested) return requested;
    // A stale `#/bots/<id>` must not silently open another bot while we replace the hash.
    if (props.botId) return undefined;
    if (!list || list.length === 0) return undefined;
    const ordered = sortBots(list);
    return ordered.find((b) => b.enabled && !b.hidden) ?? ordered[0];
  }, [list, props.botId, requested]);

  const hostProjectId = activeBot ? activeBot.host_project_id || bots?.state.hostProjectId || "__bots__" : null;
  const sessionId = activeBot?.session_id ?? null;
  const { renderWorkspace } = props;
  const workspaceNode = useMemo(
    () => (hostProjectId && sessionId ? renderWorkspace(hostProjectId, sessionId) : null),
    [renderWorkspace, hostProjectId, sessionId],
  );

  // settings is null until the first overview arrives (loading also starts false).
  const overviewReady = Boolean(bots) && (bots?.state.settings !== null || Boolean(bots?.error));

  useEffect(() => {
    if (!overviewReady || bots?.loading) return;
    if (props.botId && !requested) navigateToBot(null, { replace: true });
  }, [overviewReady, bots?.loading, props.botId, requested]);

  if (!bots || !overviewReady) {
    return props.renderCard(
      <div className="p-4">
        <SkeletonList count={4} size="md" />
      </div>,
    );
  }

  if (props.botId && !requested) {
    return props.renderCard(
      <div className="p-4">
        <SkeletonList count={4} size="md" />
      </div>,
    );
  }

  if (bots.state.settings?.enabled === false) {
    return props.renderCard(
      <EmptyState
        title="Bots are turned off"
        actions={
          <Button variant="secondary" size="sm" onClick={props.onOpenSettings}>
            Bot settings
          </Button>
        }
      >
        Turn Bots on in Settings to chat with a bot or run routines.
      </EmptyState>,
    );
  }

  if (requested && !requested.enabled) {
    return props.renderCard(
      <EmptyState
        title={`${requested.name} is disabled`}
        actions={
          <Button variant="primary" size="sm" onClick={() => void bots.updateBot(requested.id, { enabled: true })}>
            Enable bot
          </Button>
        }
      >
        This bot is turned off. Enable it to chat, run routines, or open its library.
      </EmptyState>,
    );
  }

  if (!activeBot) {
    return (
      <>
        {props.renderCard(
          <EmptyState
            title="No bots yet"
            actions={
              <>
                <Button variant="primary" size="sm" icon={Plus} onClick={openCreate}>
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
        {creatingMounted && (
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

  return workspaceNode;
}

/**
 * Lazy-mounted provider host: keeps `BotsProvider` and portal plumbing out of the entry bundle while
 * providing one shared Bots context to `BotsSidebarSection`, `SettingsPage`, and Dock tabs via the shared store.
 */
export function BotsHost(props: {
  activeBotId: string | null;
  botRouteActive?: boolean;
  onPick(): void;
  inlineSlot: HTMLDivElement | null;
  drawerSlot: HTMLDivElement | null;
  settingsSlot: HTMLDivElement | null;
  settingsNode: ReactNode;
}) {
  return (
    <BotsProvider>
      {props.settingsSlot && props.settingsNode ? createPortal(props.settingsNode, props.settingsSlot) : null}
      {props.inlineSlot
        ? createPortal(<BotsSidebarSection activeBotId={props.activeBotId} botRouteActive={props.botRouteActive} onPick={props.onPick} />, props.inlineSlot)
        : null}
      {props.drawerSlot
        ? createPortal(<BotsSidebarSection activeBotId={props.activeBotId} botRouteActive={props.botRouteActive} onPick={props.onPick} />, props.drawerSlot)
        : null}
    </BotsProvider>
  );
}

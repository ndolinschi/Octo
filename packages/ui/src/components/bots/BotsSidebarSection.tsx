import type { Bot } from "@octo/agent-client";
import { Bot as BotIcon, ChevronDown, ChevronUp, Pin, Plus } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { navigateToBot, settingsHref } from "../../lib/route";
import { BotsProvider, useOptionalBots } from "../../state/bots";
import { BotAvatar } from "../primitives/BotAvatar";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { StateGlyph } from "../primitives/StateGlyph";

const DEFAULT_VISIBLE = 3;

function activityTime(bot: Bot): number {
  if (!bot.last_activity_at) return 0;
  const parsed = Date.parse(bot.last_activity_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Hub bot first, then pinned spokes, then remaining spokes by recent activity and name. */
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

function botTrailing(bot: Bot): ReactNode | null {
  if (bot.state === "working") {
    return <StateGlyph state="working" size={12} box={16} label />;
  }
  if (bot.state === "waiting") {
    return <StateGlyph state="needs" size={12} box={16} label />;
  }
  if (bot.state === "failed") {
    return <StateGlyph state="failed" size={12} box={16} label />;
  }
  if (bot.needs_you) {
    return (
      <span className="grid size-4 shrink-0 place-items-center" title="Needs you">
        <span aria-hidden className="size-2 rounded-full bg-warn" />
        <span className="sr-only">Needs you</span>
      </span>
    );
  }
  if (bot.pinned) {
    return (
      <span className="grid size-4 shrink-0 place-items-center text-fg-3" aria-hidden>
        <Pin size={12} />
      </span>
    );
  }
  return null;
}

export type BotsSidebarSectionProps = {
  activeBotId: string | null;
  onPick(): void;
};

/**
 * Sidebar Bots section: Hub bot first, then pinned spokes, then remaining spokes (collapsed to 3 by default).
 * Lazy-loaded from `AppShell` so `BotAvatar` and its lucide icons stay out of the initial entry chunk.
 */
export function BotsSidebarSection(props: BotsSidebarSectionProps) {
  const ctx = useOptionalBots();
  const [expanded, setExpanded] = useState(false);

  const bots = ctx?.state.bots;
  const visibleBots = useMemo(() => (bots ? sortSidebarBots(bots) : []), [bots]);

  if (!ctx?.available) return null;
  if (ctx.state.settings?.enabled === false) return null;
  if (ctx.state.settings === null && ctx.state.bots.length === 0) return null;

  const hasMore = visibleBots.length > DEFAULT_VISIBLE;
  const shownBots = expanded || !hasMore ? visibleBots : visibleBots.slice(0, DEFAULT_VISIBLE);

  const openBotSettings = () => {
    window.location.hash = settingsHref("bots");
    props.onPick();
  };

  return (
    <section data-sidebar-bots aria-label="Bots" className="flex shrink-0 flex-col">
      <div data-side-caption className="mb-1 flex h-5 shrink-0 items-center pr-0.5 pl-2">
        <h2 className="text-xs text-fg-3">Bots</h2>
        <IconButton icon={Plus} size="xs" label="Add or manage bots" className="-my-0.5 ml-auto" data-warm="settings" onClick={openBotSettings} />
      </div>
      {shownBots.length === 0 ? (
        <ListRow
          size="md"
          tone="quiet"
          leading={<Glyph icon={BotIcon} size={16} className="text-fg-3" />}
          title="Set up Bots"
          data-warm="settings"
          onClick={openBotSettings}
        />
      ) : (
        <ul className="flex flex-col">
          {shownBots.map((bot) => {
            const trailing = botTrailing(bot);
            return (
              <li key={bot.id}>
                <ListRow
                  size="md"
                  data-bot-row={bot.id}
                  data-warm="bots-workspace"
                  leading={<BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} role={bot.role} size="sm" />}
                  title={bot.name}
                  selected={props.activeBotId === bot.id}
                  {...(trailing !== null ? { trailing, trailingShown: true } : {})}
                  onClick={() => {
                    navigateToBot(bot.id);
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
    </section>
  );
}

/**
 * Lazy-mounted provider host: keeps `BotsProvider` and portal plumbing out of the entry bundle while
 * providing one shared Bots context to `BotsSidebarSection`, `BotsWorkspace`, and `SettingsPage`.
 */
export function BotsHost(props: {
  activeBotId: string | null;
  onPick(): void;
  inlineSlot: HTMLDivElement | null;
  drawerSlot: HTMLDivElement | null;
  workspaceSlot: HTMLDivElement | null;
  workspaceNode: ReactNode;
  settingsSlot: HTMLDivElement | null;
  settingsNode: ReactNode;
}) {
  return (
    <BotsProvider>
      {props.settingsSlot && props.settingsNode ? createPortal(props.settingsNode, props.settingsSlot) : null}
      {props.inlineSlot ? createPortal(<BotsSidebarSection activeBotId={props.activeBotId} onPick={props.onPick} />, props.inlineSlot) : null}
      {props.drawerSlot ? createPortal(<BotsSidebarSection activeBotId={props.activeBotId} onPick={props.onPick} />, props.drawerSlot) : null}
      {props.workspaceSlot && props.workspaceNode ? createPortal(props.workspaceNode, props.workspaceSlot) : null}
    </BotsProvider>
  );
}

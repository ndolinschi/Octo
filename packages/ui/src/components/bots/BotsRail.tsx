import type { Bot } from "@octo/agent-client";
import { Plus, Search } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { formatRelative } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import type { GlyphState } from "../../lib/stateGlyph";
import { BotAvatar } from "../primitives/BotAvatar";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { InlineButton } from "../primitives/InlineButton";
import { ListRow } from "../primitives/ListRow";
import { ScrollArea } from "../primitives/ScrollArea";
import { SearchField } from "../primitives/SearchField";
import { StateGlyph } from "../primitives/StateGlyph";

export type BotsRailProps = {
  bots: readonly Bot[];
  activeBotId: string | null;
  onSelectBot(botId: string): void;
  onNewBot(): void;
  /** Omit outer panel frame when rendered inside a mobile Sheet/drawer. */
  embedded?: boolean;
  className?: string;
};

function botGlyphState(bot: Bot): GlyphState | null {
  if (bot.needs_you || bot.pending_approvals > 0 || bot.pending_inputs > 0) return "needs";
  if (bot.state === "working") return "working";
  if (bot.state === "failed") return "failed";
  if (bot.state === "queued") return "queued";
  if (bot.state === "waiting") return "needs";
  return null;
}

function matchesQuery(bot: Bot, q: string): boolean {
  if (!q) return true;
  const hay = `${bot.name} ${bot.slug} ${bot.charter} ${bot.last_message ?? ""}`.toLowerCase();
  return hay.includes(q);
}

function sortSpokes(list: readonly Bot[]): Bot[] {
  return [...list].sort((a, b) => {
    const aNeeds = a.needs_you || a.pending_approvals > 0 || a.pending_inputs > 0 ? 1 : 0;
    const bNeeds = b.needs_you || b.pending_approvals > 0 || b.pending_inputs > 0 ? 1 : 0;
    if (aNeeds !== bNeeds) return bNeeds - aNeeds;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const aTime = a.last_activity_at ? Date.parse(a.last_activity_at) : 0;
    const bTime = b.last_activity_at ? Date.parse(b.last_activity_at) : 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Left rail of the Bots Workspace: prominent Hub Bot header card, collapsible search, "+" create spoke action,
 * and a two-line `ListRow` list of Spoke bots with status glyphs, attention badges, and relative timestamps.
 */
export function BotsRail(props: BotsRailProps) {
  const { bots, activeBotId, onSelectBot, onNewBot, embedded = false, className } = props;
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  const visibleBots = useMemo(() => {
    const shown = bots.filter((b) => !b.hidden);
    return shown.length > 0 ? shown : [...bots];
  }, [bots]);

  const anyWorking = visibleBots.some((b) => b.state === "working");
  const now = useNow(anyWorking);

  const trimmedQuery = query.trim().toLowerCase();
  const hubBot = useMemo(() => visibleBots.find((b) => b.role === "hub") ?? null, [visibleBots]);
  const showHub = hubBot !== null && matchesQuery(hubBot, trimmedQuery);

  const spokes = useMemo(() => {
    const filtered = visibleBots.filter((b) => b.id !== hubBot?.id && matchesQuery(b, trimmedQuery));
    return sortSpokes(filtered);
  }, [visibleBots, hubBot, trimmedQuery]);

  const hubActive = hubBot !== null && activeBotId === hubBot.id;
  const hubGlyph = hubBot ? botGlyphState(hubBot) : null;
  const hubAttention = hubBot ? hubBot.pending_approvals + hubBot.pending_inputs : 0;

  return (
    <aside
      data-bots-rail=""
      aria-label="Bots"
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-clip contain-inline-size",
        !embedded &&
          "rounded-xl border border-panel-edge bg-panel shadow-panel max-sm:rounded-none max-sm:border-0 max-sm:shadow-none phone:rounded-none phone:border-0 phone:shadow-none",
        className,
      )}
    >
      <div className="flex h-ctl-lg shrink-0 items-center gap-1 border-b border-line px-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">Bots</span>
        <IconButton
          icon={Search}
          label={searchOpen ? "Hide bot search" : "Search bots"}
          size="sm"
          pressed={searchOpen || trimmedQuery.length > 0}
          onClick={() => {
            setSearchOpen((open) => {
              const next = !open;
              if (next) {
                window.setTimeout(() => searchRef.current?.focus(), 0);
              } else {
                setQuery("");
              }
              return next;
            });
          }}
        />
        <IconButton icon={Plus} label="New spoke bot" size="sm" data-new-bot="" onClick={onNewBot} />
      </div>

      {(searchOpen || trimmedQuery.length > 0) && (
        <div className="shrink-0 border-b border-line px-pane py-2">
          <SearchField ref={searchRef} size="sm" align="rows" label="Filter bots" placeholder="Filter bots…" value={query} onChange={setQuery} />
        </div>
      )}

      {showHub && (
        <div className="shrink-0 border-b border-line p-pane">
          <InlineButton
            onPress={() => onSelectBot(hubBot.id)}
            aria-current={hubActive ? "page" : undefined}
            data-hub-card={hubBot.id}
            className={cn(
              "flex w-full cursor-pointer flex-col gap-2 rounded-lg border p-3 text-left focus-inset transition-colors duration-fast",
              hubActive ? "border-line-strong bg-active" : "border-line bg-raised/70 hover:bg-hover",
            )}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <BotAvatar icon={hubBot.avatar_icon} color={hubBot.avatar_color} role={hubBot.role} size="lg" />
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm font-medium text-fg">{hubBot.name}</span>
                  <span className="shrink-0 rounded-sm bg-accent/15 px-1.5 py-0.5 text-[11px] leading-none font-medium text-accent">Hub</span>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-fg-3">
                  {hubGlyph && <StateGlyph state={hubGlyph} size={12} label />}
                  {hubAttention > 0 && (
                    <span className="font-medium text-warn tabular-nums">{hubAttention === 1 ? "1 needs you" : `${hubAttention} need you`}</span>
                  )}
                  {hubBot.last_activity_at && <span className="ml-auto shrink-0 tabular-nums">{formatRelative(hubBot.last_activity_at, now)}</span>}
                </div>
              </div>
            </div>
            {(hubBot.last_message || hubBot.charter) && (
              <p className="line-clamp-2 text-xs leading-relaxed text-fg-2">{hubBot.last_message || hubBot.charter}</p>
            )}
          </InlineButton>
        </div>
      )}

      <ScrollArea className="min-h-0 flex-1 px-pane py-2">
        <div className="mb-1 flex items-center justify-between px-2">
          <span className="text-xs font-medium text-fg-3">Spokes</span>
          <span className="text-xs text-fg-3 tabular-nums">{spokes.length}</span>
        </div>

        {spokes.length > 0 ? (
          <div role="list" className="flex flex-col gap-0.5">
            {spokes.map((bot) => {
              const glyph = botGlyphState(bot);
              const attention = bot.pending_approvals + bot.pending_inputs;
              const preview = bot.last_message?.trim() || bot.charter.trim() || "No activity yet";
              const rel = bot.last_activity_at ? formatRelative(bot.last_activity_at, now) : "";
              return (
                <ListRow
                  key={bot.id}
                  size="lg"
                  selected={bot.id === activeBotId}
                  data-bot-row={bot.id}
                  onClick={() => onSelectBot(bot.id)}
                  leading={<BotAvatar icon={bot.avatar_icon} color={bot.avatar_color} role={bot.role} size="md" />}
                  title={bot.name}
                  description={preview}
                  meta={
                    glyph || attention > 0 || rel ? (
                      <span className="inline-flex items-center gap-1.5">
                        {glyph && <StateGlyph state={glyph} size={12} label />}
                        {attention > 0 && (
                          <span
                            aria-label={`${attention} pending`}
                            className="inline-flex min-w-4 items-center justify-center rounded-full bg-warn/20 px-1 text-[10px] leading-4 font-medium text-warn tabular-nums"
                          >
                            {attention}
                          </span>
                        )}
                        {rel && <span>{rel}</span>}
                      </span>
                    ) : undefined
                  }
                  className="h-auto min-h-12 py-1.5 [&>button]:gap-2.5 [&>button>span:first-child]:size-8"
                />
              );
            })}
          </div>
        ) : trimmedQuery ? (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <p className="text-xs text-fg-3">No bots match &ldquo;{query.trim()}&rdquo;.</p>
            <Button variant="quiet" size="xs" onClick={() => setQuery("")}>
              Clear filter
            </Button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
            <p className="text-xs text-fg-3">No spoke bots yet.</p>
            <Button variant="secondary" size="xs" icon={Plus} onClick={onNewBot}>
              New spoke bot
            </Button>
          </div>
        )}
      </ScrollArea>
    </aside>
  );
}

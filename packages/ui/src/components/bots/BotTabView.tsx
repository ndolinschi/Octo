import type { Bot } from "@octo/agent-client";
import { Square } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { GlyphState } from "../../lib/stateGlyph";
import { useApp } from "../../state/app";
import { useOptionalBots } from "../../state/bots";
import type { TabId } from "../../state/workspace/layout";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { SkeletonList } from "../primitives/Skeleton";
import { StateGlyph } from "../primitives/StateGlyph";
import { ViewTabs, type ViewTab } from "../primitives/ViewTabs";
import { BotConfigPanel, type BotConfigTab } from "./BotConfigPanel";

export type BotTabViewMode = "chat" | BotConfigTab;

const TABS: readonly ViewTab<BotTabViewMode>[] = [
  { id: "chat", label: "Chat" },
  { id: "config", label: "Config" },
  { id: "routines", label: "Routines" },
  { id: "library", label: "Library" },
];

export type BotChatSlot = (props: { hostProjectId: string; sessionId: string; tab: TabId }) => ReactNode;

export type BotTabViewProps = {
  botId: string;
  tab: TabId;
  renderChat: BotChatSlot;
  onClose?: (() => void) | undefined;
};

function botGlyph(bot: Bot): GlyphState | null {
  if (bot.state === "working") return "working";
  if (bot.state === "waiting" || bot.needs_you) return "needs";
  if (bot.state === "failed") return "failed";
  if (bot.state === "queued") return "queued";
  return null;
}

/**
 * Native multi-instance Bot dock tab (`bot:<botId>`).
 * Pairs Octo's real `ConversationView` (supplied via `renderChat` by `dock/TabView`) with
 * monochrome `Config`, `Routines`, and `Library` views under a single quiet `ViewTabs` bar.
 */
export function BotTabView(props: BotTabViewProps) {
  const { botId, tab, renderChat, onClose } = props;
  const { bridge } = useApp();
  const bots = useOptionalBots();
  const [view, setView] = useState<BotTabViewMode>("chat");
  const [stopping, setStopping] = useState(false);

  if (!bots || (bots.loading && bots.state.bots.length === 0)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-4">
        <SkeletonList count={4} size="md" />
      </div>
    );
  }

  const bot = bots.state.bots.find((b) => b.id === botId);
  if (!bot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <EmptyState
          title="Bot not found"
          actions={
            onClose ? (
              <Button variant="secondary" size="sm" onClick={onClose}>
                Close tab
              </Button>
            ) : undefined
          }
        >
          This bot may have been deleted or disabled.
        </EmptyState>
      </div>
    );
  }

  const hostProjectId = bot.host_project_id || bots.state.hostProjectId || "__bots__";
  const glyph = botGlyph(bot);

  const handleStop = async () => {
    setStopping(true);
    try {
      await bots.stopBot(bot.id);
    } finally {
      setStopping(false);
    }
  };

  return (
    <section data-bot-tab={bot.id} aria-label={bot.name} className="flex h-full min-h-0 flex-1 flex-col">
      <ViewTabs<BotTabViewMode>
        label={`${bot.name} views`}
        options={TABS}
        value={view}
        onChange={setView}
        trailing={
          glyph !== null || bot.state === "working" ? (
            <div className="flex items-center gap-2">
              {glyph !== null && <StateGlyph state={glyph} size={12} box={16} label />}
              {bot.state === "working" && (
                <Button variant="quiet" size="xs" icon={Square} loading={stopping} onClick={() => void handleStop()}>
                  Stop
                </Button>
              )}
            </div>
          ) : undefined
        }
      />
      {view === "chat" ? (
        <div className="flex min-h-0 flex-1 flex-col">{renderChat({ hostProjectId, sessionId: bot.session_id, tab })}</div>
      ) : (
        <BotConfigPanel
          bot={bot}
          view={view}
          onViewChange={setView}
          hideTabs
          onDeleted={onClose}
          onEditRoutineInChat={(prompt) => {
            setView("chat");
            void bridge.bots?.sendMessage(bot.id, prompt);
          }}
        />
      )}
    </section>
  );
}

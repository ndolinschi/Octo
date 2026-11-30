import { Square } from "lucide-react";
import { useState, type ReactNode } from "react";
import { focusSoon } from "../../lib/focus";
import { useOptionalBots } from "../../state/bots";
import type { TabId } from "../../state/workspace/layout";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { SkeletonList } from "../primitives/Skeleton";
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
  onPrefillChat?: ((sessionId: string, text: string) => void) | undefined;
  onClose?: (() => void) | undefined;
};

/**
 * Native multi-instance Bot dock tab (`bot:<botId>`).
 * Pairs Octo's real `ConversationView` (supplied via `renderChat` by `dock/TabView`) with
 * monochrome `Config`, `Routines`, and `Library` views under a single quiet `ViewTabs` bar.
 */
export function BotTabView(props: BotTabViewProps) {
  const { botId, tab, renderChat, onPrefillChat, onClose } = props;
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
  const isActive = bot.state === "working" || bot.state === "waiting";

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
          view !== "chat" && isActive ? (
            <Button variant="quiet" size="xs" icon={Square} loading={stopping} onClick={() => void handleStop()}>
              Stop
            </Button>
          ) : undefined
        }
      />
      <div className={view === "chat" ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "hidden"} aria-hidden={view !== "chat" || undefined}>
        {renderChat({ hostProjectId, sessionId: bot.session_id, tab })}
      </div>
      {view !== "chat" && (
        <BotConfigPanel
          bot={bot}
          view={view}
          onViewChange={setView}
          hideTabs
          onDeleted={onClose}
          onEditRoutineInChat={(prompt) => {
            onPrefillChat?.(bot.session_id, prompt);
            setView("chat");
            focusSoon(() => document.querySelector<HTMLElement>(`[data-bot-tab="${bot.id}"] textarea`));
          }}
        />
      )}
    </section>
  );
}

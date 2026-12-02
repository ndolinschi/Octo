import { Info } from "lucide-react";
import { lazy, memo, Suspense, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { focusSoon } from "../../lib/focus";
import { PANEL_COLUMN } from "../../lib/panelColumn";
import { usePhone } from "../../lib/phone";
import { useOptionalBots } from "../../state/bots";
import type { BotTabSection, TabId } from "../../state/workspace/layout";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { IconButton } from "../primitives/IconButton";
import { Panel, PanelBody } from "../primitives/Panel";
import { SkeletonList } from "../primitives/Skeleton";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";

const BotConfigPanel = lazy(() => import("./BotConfigPanel").then((m) => ({ default: m.BotConfigPanel })));

export type BotChatSlot = (props: { hostProjectId: string; sessionId: string; tab: TabId }) => ReactNode;

export type BotTabViewProps = {
  botId: string;
  section?: BotTabSection | undefined;
  tab: TabId;
  renderChat: BotChatSlot;
  onOpenSection?: ((section: BotTabSection) => void) | undefined;
  onFocusChat?: (() => void) | undefined;
  onPrefillChat?: ((sessionId: string, text: string) => void) | undefined;
  onClose?: (() => void) | undefined;
};

function BotSectionFallback({ section }: { section: BotTabSection }) {
  const phone = usePhone();
  const meta = BOT_SECTION_TABS[section];
  return (
    <Panel
      name={`bot-${section}`}
      title={meta.label}
      lead={phone ? undefined : <IconButton icon={Info} size="sm" label={meta.purpose} className="text-fg-3" />}
    >
      <PanelBody>
        <div className={cn("mx-auto", PANEL_COLUMN)}>
          <SkeletonList count={4} size="md" twoLine />
        </div>
      </PanelBody>
    </Panel>
  );
}

/**
 * Native multi-instance Bot dock tab:
 * - `bot:<botId>` renders Octo's real `ConversationView` with zero extra sub-tab chrome.
 * - `bot:<botId>:config | routines | library` renders that bot-specific section as its own dock tab
 *   wrapped in the standard `<Panel>` frame so Config, Routines, and Library can live in split dock tab groups beside the bot's chat.
 */
export const BotTabView = memo(function BotTabView(props: BotTabViewProps) {
  const { botId, section, tab, renderChat, onOpenSection, onFocusChat, onPrefillChat, onClose } = props;
  const bots = useOptionalBots();

  if (!bots || (bots.loading && bots.state.bots.length === 0)) {
    if (section) {
      return <BotSectionFallback section={section} />;
    }
    return (
      <PanelBody>
        <div className={cn("mx-auto", PANEL_COLUMN)}>
          <SkeletonList count={4} size="md" />
        </div>
      </PanelBody>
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
          This bot may have been deleted.
        </EmptyState>
      </div>
    );
  }

  if (bots.state.settings?.enabled === false) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <EmptyState title="Bots are turned off">Turn Bots on in Settings to use this bot.</EmptyState>
      </div>
    );
  }

  if (!bot.enabled) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <EmptyState
          title={`${bot.name} is disabled`}
          actions={
            <Button variant="primary" size="sm" onClick={() => void bots.updateBot(bot.id, { enabled: true })}>
              Enable bot
            </Button>
          }
        >
          This bot is turned off. Enable it to chat, run routines, or open its library.
        </EmptyState>
      </div>
    );
  }

  if (section) {
    return (
      <section data-bot-tab={bot.id} data-bot-section={section} aria-label={`${bot.name} ${section}`} className="flex h-full min-h-0 flex-1 flex-col">
        <Suspense fallback={<BotSectionFallback section={section} />}>
          <BotConfigPanel
            bot={bot}
            view={section}
            tab={tab}
            onViewChange={(next) => onOpenSection?.(next)}
            hideTabs
            onDeleted={onClose}
            onEditRoutineInChat={(prompt) => {
              onPrefillChat?.(bot.session_id, prompt);
              onFocusChat?.();
              focusSoon(() => {
                for (const el of document.querySelectorAll<HTMLElement>("[data-bot-tab]:not([data-bot-section])")) {
                  if (el.getAttribute("data-bot-tab") === bot.id) {
                    const ta = el.querySelector<HTMLElement>("textarea");
                    if (ta) return ta;
                  }
                }
                return document.getElementById("octo-composer");
              });
            }}
          />
        </Suspense>
      </section>
    );
  }

  const hostProjectId = bot.host_project_id || bots.state.hostProjectId || "__bots__";

  return (
    <section data-bot-tab={bot.id} aria-label={bot.name} className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {renderChat({ hostProjectId, sessionId: bot.session_id, tab })}
    </section>
  );
});

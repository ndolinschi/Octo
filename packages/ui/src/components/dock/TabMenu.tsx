import { sessionChoices } from "../../lib/sessions/picker";
import { findBotTabBySession } from "../../state/botTabs";
import { useProject } from "../../state/project";
import { CHAT, parseTab, type BotTabSection, type TabId } from "../../state/workspace/layout";
import { MOD, useWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Menu, type MenuItem } from "../primitives/Menu";
import { sessionMenuItems, useCreateProjectSession, useSyncProjectSessions } from "../shell/sessionSwitcher";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";

const BOT_SECTIONS: readonly BotTabSection[] = ["config", "routines", "library"];

/** The context menu of a tab (decision 25; "Maximise" is decision 78). `tabs` are the tabs of the strip it opened in. */
export default function TabMenu(props: { tab: TabId; x: number; y: number; tabs: readonly TabId[]; maximised: boolean; onClose(): void }) {
  const ws = useWorkspace();
  const { project, state } = useProject();
  const createSession = useCreateProjectSession();
  const { tab } = props;
  const isBotsHost = project?.id === "__bots__";
  useSyncProjectSessions(tab === CHAT && Boolean(project) && !isBotsHost);
  const at = props.tabs.indexOf(tab);
  const items: MenuItem[] = [];
  const ref = parseTab(tab);
  const activeSid = ws.chatSessionId ?? state.sessions.defaultId;
  const botId = ref?.kind === "bot" ? ref.botId : tab === CHAT && isBotsHost && activeSid ? findBotTabBySession(activeSid)?.id : undefined;
  if (botId) {
    const currentSection = ref?.kind === "bot" ? ref.section : undefined;
    if (currentSection) {
      items.push({ id: "bot-chat", label: "Open chat", run: () => ws.openBot(botId) });
    }
    for (const sec of BOT_SECTIONS) {
      if (sec === currentSection) continue;
      const meta = BOT_SECTION_TABS[sec];
      items.push({ id: `bot-${sec}`, label: `Open ${meta.label}`, icon: meta.icon, run: () => ws.openBot(botId, sec) });
    }
    items.push({ id: "sep-bot", separator: true });
  }
  if (tab === CHAT && project && !isBotsHost) {
    const sessions = sessionChoices(state.sessions.list);
    items.push(
      ...sessionMenuItems({
        sessions,
        activeId: activeSid,
        onSelect: (id) => ws.showSession(id),
        onCreate: (target) =>
          void createSession(target).catch(() => {
            if (ws.toolEnabled("sessions")) ws.openTool("sessions");
          }),
        ...(ws.toolEnabled("sessions") ? { onShowAll: () => ws.openTool("sessions") } : {}),
      }),
      { id: "sep-session", separator: true },
    );
  }
  if (!ws.narrow) {
    items.push(
      { id: "move", label: "Move to the other side", shortcut: `${MOD}\\`, disabled: !ws.canMoveToOtherSide(tab), run: () => ws.moveToOtherSide(tab) },
      { id: "split", label: "Split right", disabled: !ws.canSplitRight(tab), run: () => ws.splitRight(tab) },
      { id: "maximise", label: props.maximised ? "Restore the panel" : "Maximise", shortcut: `${MOD}Shift+Enter`, run: () => ws.toggleMaximise(tab) },
      { id: "sep", separator: true },
    );
  }
  items.push(
    { id: "close", label: "Close", shortcut: `${MOD}W`, disabled: !ws.canClose(tab), run: () => ws.requestClose([tab]) },
    { id: "others", label: "Close others", disabled: props.tabs.filter((t) => t !== tab && ws.canClose(t)).length === 0, run: () => ws.closeOthers(tab) },
    { id: "right", label: "Close tabs to the right", disabled: !props.tabs.slice(at + 1).some((t) => ws.canClose(t)), run: () => ws.closeRight(tab) },
    { id: "sep2", separator: true },
    { id: "reopen", label: "Reopen closed tab", shortcut: `${MOD}Shift+T`, disabled: !ws.canReopen, run: () => ws.reopenClosed() },
  );
  return <Menu label="Tab actions" x={props.x} y={props.y} items={items} onClose={props.onClose} />;
}

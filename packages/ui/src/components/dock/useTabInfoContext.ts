import { useMemo, useSyncExternalStore } from "react";
import type { FileKey } from "../../lib/files";
import { getBotTabState, useBotTabsRevision } from "../../state/botTabs";
import { getBrowserTabPins, getBrowserTabState, useBrowserTabsRevision } from "../../state/browserTabs";
import { useCode } from "../../state/code";
import { useOptionalComments } from "../../state/comments";
import { getPlanTabState, hasPendingPlanForSession, usePlanTabsRevision } from "../../state/planTabs";
import { getPluginPanel, getPluginTabsRevision, subscribePluginTabs } from "../../state/pluginTabs";
import { useProject } from "../../state/project";
import { getTerminalTabState, useTerminalTabsRevision } from "../../state/terminalTabs";
import { toolTab, type TabId } from "../../state/workspace/layout";
import { useWorkspace } from "../../state/workspace/WorkspaceProvider";
import type { tabInfo } from "./tabInfo";

export type TabInfoContext = Parameters<typeof tabInfo>[1];

const NOOP_SUBSCRIBE = () => () => undefined;

/**
 * Subscribes to the external tab-metadata stores (browser, terminal, plan, bot, plugin) and builds the
 * shared `tabInfo` context used by `TabStrip`, `TabPicker`, `PhoneHeader`, and `PhoneMoreSheet`.
 */
export function useTabInfoContext(options?: {
  /** Tabs currently being rendered; when provided, bot/plugin revisions and pending-plan checks are scoped to them. */
  tabs?: readonly TabId[] | undefined;
}): TabInfoContext {
  const ws = useWorkspace();
  const code = useCode();
  const { state, project, projectId } = useProject();
  const counts = useOptionalComments()?.counts;

  const tabs = options?.tabs;
  const watchBots = tabs === undefined || projectId === "__bots__" || tabs.some((t) => t.startsWith("bot:"));
  const watchPlugins = tabs === undefined || tabs.some((t) => t.startsWith("plugin:"));
  const checkPlans = tabs === undefined || tabs.includes(toolTab("plans"));

  const browserRev = useBrowserTabsRevision(projectId);
  const terminalRev = useTerminalTabsRevision(projectId);
  const planRev = usePlanTabsRevision(projectId);
  const botRev = useBotTabsRevision(watchBots);
  const pluginRev = useSyncExternalStore(
    watchPlugins ? subscribePluginTabs : NOOP_SUBSCRIBE,
    () => (watchPlugins ? getPluginTabsRevision() : 0),
    () => (watchPlugins ? getPluginTabsRevision() : 0),
  );

  const focusedSessionId = ws.focusedSessionId ?? state.sessions.defaultId;
  const hasPendingPlan = checkPlans && hasPendingPlanForSession(projectId, focusedSessionId);
  const { chatSessionId, runStatuses } = ws;
  const { file } = code;
  const projectName = project?.name;
  const orchestratorId = project?.orchestrator_agent_id;

  const sessionById = useMemo(() => new Map(state.sessions.list.map((s) => [s.id, s])), [state.sessions.list]);

  return useMemo<TabInfoContext>(() => {
    void browserRev;
    void terminalRev;
    void planRev;
    void botRev;
    void pluginRev;
    return {
      state,
      projectName,
      orchestratorId,
      chatSessionId,
      sessionById,
      file,
      comments: (key: FileKey) => counts?.get(key) ?? 0,
      runStatus: (name: string) => runStatuses[name.toLowerCase()] ?? null,
      browser: (id: string) => {
        const b = getBrowserTabState(projectId, id);
        return { url: b.url, title: b.title, pins: getBrowserTabPins(projectId, id) };
      },
      terminal: (id: string) => getTerminalTabState(projectId, id),
      plan: (id: string) => getPlanTabState(projectId, id),
      hasPendingPlan,
      bot: (id: string) => getBotTabState(id),
      plugin: (pluginId: string, viewId: string) => getPluginPanel(pluginId, viewId),
    };
  }, [
    browserRev,
    terminalRev,
    planRev,
    botRev,
    pluginRev,
    state,
    projectName,
    orchestratorId,
    chatSessionId,
    sessionById,
    file,
    counts,
    runStatuses,
    projectId,
    hasPendingPlan,
  ]);
}

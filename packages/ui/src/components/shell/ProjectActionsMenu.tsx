import { totalTokens } from "@octo/agent-client";
import { formatTokens, structuredError, errorMessage } from "../../lib/format";
import { saveConversation } from "../../lib/download";
import { MOD_LABEL } from "../../lib/keys";
import { budgetState } from "../../lib/modelsMore";
import { mayChangeProject, ON_YOUR_COMPUTER } from "../../lib/remoteDevice";
import { settingsHref } from "../../lib/route";
import { sessionChoices } from "../../lib/sessions/picker";
import { isTabEnabled } from "../../lib/tabFlags";
import { useAppBridge } from "../../state/app";
import { useHost } from "../../state/host";
import { useProject } from "../../state/project";
import { useTabFlags } from "../../state/tabFlags";
import type { BotTabSection, ToolTab } from "../../state/workspace/layout";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { setTranscriptView, TRANSCRIPT_VIEW_DETAIL, TRANSCRIPT_VIEW_LABEL, TRANSCRIPT_VIEWS, useTranscriptView } from "../../lib/transcriptView";
import { Menu, type MenuItem } from "../primitives/Menu";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";
import { sessionMenuItems, useCreateProjectSession, useSyncProjectSessions } from "./sessionSwitcher";

const BOT_ACTIONS = [
  { id: "config" as BotTabSection, label: "Bot config", icon: BOT_SECTION_TABS.config.icon },
  { id: "routines" as BotTabSection, label: "Bot routines", icon: BOT_SECTION_TABS.routines.icon },
  { id: "library" as BotTabSection, label: "Bot library", icon: BOT_SECTION_TABS.library.icon },
];

/** A failed action in the shape `ErrorNotice` takes: the harness's `message`, `hint`, `action`, `details`. */
export type Failure = NonNullable<ReturnType<typeof structuredError>> & { title?: string };

/** The "⋯" menu of the project's actions. Its own chunk: `ProjectActions` loads it when the menu is first opened. */
export default function ProjectActionsMenu(props: {
  x: number;
  y: number;
  onClose(): void;
  /** A failed action (session create or export): the owner shows it as the standard error notice, with the harness's own message. */
  onFailure(failure: Failure): void;
}) {
  const { project, state } = useProject();
  const { openProjectInEditor, remoteDevice } = useHost();
  const bridge = useAppBridge();
  const tabFlags = useTabFlags();
  const ws = useOptionalWorkspace();
  const createSession = useCreateProjectSession();
  const viewMode = useTranscriptView();
  const isBotsHost = project?.id === "__bots__";
  useSyncProjectSessions(Boolean(project) && !isBotsHost);
  if (!project) return null;
  const canShow = (tool: ToolTab) => (ws ? ws.toolEnabled(tool) : isTabEnabled(tabFlags, tool, { memoryBlocked: project.memory?.auto_memory === "blocked" }));
  const tokens = totalTokens(state);
  const total = tokens.input + tokens.output;
  const budget = budgetState(project.spent_usd, project.budget_usd);
  const sessions = sessionChoices(state.sessions.list);
  const activeId = ws?.chatSessionId ?? state.sessions.defaultId;
  const activeBotId = ws?.activeBotId ?? null;
  const botItems: MenuItem[] =
    activeBotId && ws
      ? BOT_ACTIONS.map((a) => ({
          id: `bot-${a.id}`,
          label: a.label,
          icon: a.icon,
          run: () => ws.openBot(activeBotId, a.id),
        }))
      : [];
  const toolItems: MenuItem[] = [
    ...(canShow("agents") ? [{ id: "agents", label: "Show agents", disabled: !ws, run: () => ws?.openTool("agents") }] : []),
    ...(canShow("details") ? [{ id: "details", label: "Show project details", disabled: !ws, run: () => ws?.openTool("details") }] : []),
    ...(canShow("usage") ? [{ id: "usage", label: "Show usage", disabled: !ws, run: () => ws?.openTool("usage") }] : []),
    ...(canShow("side") ? [{ id: "side", label: "Ask a side question", shortcut: `${MOD_LABEL};`, disabled: !ws, run: () => ws?.openTool("side") }] : []),
  ];
  return (
    <Menu
      label={isBotsHost ? "Bot actions" : "Project actions"}
      x={props.x}
      y={props.y}
      alignEnd
      onClose={props.onClose}
      items={[
        ...(isBotsHost
          ? botItems
          : sessionMenuItems({
              sessions,
              activeId,
              disabled: !ws,
              onSelect: (id) => ws?.showSession(id),
              onCreate: (target) =>
                void createSession(target).catch((e: unknown) =>
                  props.onFailure({ ...(structuredError(e) ?? { message: errorMessage(e) }), title: "Could not start session" }),
                ),
              ...(canShow("sessions") ? { onShowAll: () => ws?.openTool("sessions") } : {}),
            })),
        ...(!isBotsHost && botItems.length > 0 ? [{ id: "sep-bot", separator: true as const }, ...botItems] : []),
        ...(toolItems.length > 0 ? [{ id: "sep-tools", separator: true as const }, ...toolItems] : []),
        { id: "sep-view", separator: true },
        { id: "view-caption", caption: "Transcript view", shortcut: "Ctrl+O" },
        ...TRANSCRIPT_VIEWS.map((v) => ({
          id: `view:${v}`,
          label: TRANSCRIPT_VIEW_LABEL[v],
          title: TRANSCRIPT_VIEW_DETAIL[v],
          checked: viewMode === v,
          run: () => setTranscriptView(v),
        })),
        { id: "sep", separator: true },
        ...(!isBotsHost && openProjectInEditor
          ? [{ id: "editor", label: "Open in editor", disabled: project.folders.length === 0, run: () => openProjectInEditor(project.id) }]
          : []),
        ...(bridge.exportConversation || bridge.exportConversationUrl
          ? [
              {
                id: "export",
                label: "Export session (Markdown)",
                run: () =>
                  void saveConversation(bridge, project.id).catch((e: unknown) =>
                    props.onFailure({ ...(structuredError(e) ?? { message: errorMessage(e) }), title: "Could not export" }),
                  ),
              },
            ]
          : []),
        isBotsHost
          ? { id: "bots-settings", label: "Bots settings", run: () => window.location.assign(settingsHref("bots")) }
          : mayChangeProject(remoteDevice)
            ? { id: "settings", label: "Project settings", disabled: !ws, run: () => ws?.openSettings() }
            : { id: "settings", label: "Project settings", sub: ON_YOUR_COMPUTER, disabled: true, run: () => undefined },
        ...(total > 0 || budget?.tone === "fg-3"
          ? [
              { id: "sep-footer", separator: true as const },
              ...(total > 0
                ? [
                    {
                      id: "tokens",
                      caption: `${formatTokens(total)} tokens used`,
                      title: `${total.toLocaleString()} tokens used in this project (${tokens.input.toLocaleString()} in, ${tokens.output.toLocaleString()} out)`,
                    },
                  ]
                : []),
              ...(budget?.tone === "fg-3" ? [{ id: "budget", caption: `Budget: ${budget.text}` }] : []),
            ]
          : []),
      ]}
    />
  );
}

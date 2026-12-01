import { sessionRoot } from "@octo/agent-client";
import { lazy, Suspense, useCallback } from "react";
import { ProjectProvider, useProject } from "../../state/project";
import { SessionScope } from "../../state/session";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { botTab, sessionTab, type BotTabSection, type TabId } from "../../state/workspace/layout";
import { prefillComposer } from "../chat/composerDraft";
import type { BotChatSlot } from "../bots/BotTabView";
import { ConversationView } from "../chat/ConversationView";
import { SkeletonList } from "../primitives/Skeleton";

const BotTabView = lazy(() => import("../bots/BotTabView").then((m) => ({ default: m.BotTabView })));

function BotSessionConversation(props: { sessionId: string; tab: TabId }) {
  const { project, state, parallel } = useProject();
  if (!project) {
    return (
      <div className="p-4">
        <SkeletonList count={4} size="md" />
      </div>
    );
  }
  const root = (parallel ? sessionRoot(state, props.sessionId) : "") || project.orchestrator_agent_id;
  return (
    <SessionScope sessionId={props.sessionId} keyed>
      <ConversationView key={props.sessionId} agentId={root} tab={props.tab} />
    </SessionScope>
  );
}

/** Composes Octo's real `ConversationView` inside a `bot:<botId>` tab, reusing the shared `__bots__` ProjectProvider from Dock or __bots__ host. */
function BotConversation(props: { hostProjectId: string; sessionId: string; tab: TabId }) {
  const outer = useProject();
  if (outer.projectId === props.hostProjectId) {
    return <BotSessionConversation sessionId={props.sessionId} tab={props.tab} />;
  }
  return (
    <ProjectProvider key={props.hostProjectId} projectId={props.hostProjectId}>
      <BotSessionConversation sessionId={props.sessionId} tab={props.tab} />
    </ProjectProvider>
  );
}

const renderBotChat: BotChatSlot = (props) => <BotConversation {...props} />;

export function BotDockTab(props: { botId: string; section?: BotTabSection | undefined; tab: TabId }) {
  const ws = useOptionalWorkspace();
  const openBot = ws?.openBot;
  const dropTab = ws?.dropTab;
  const memory = ws?.memory;

  const onOpenSection = useCallback((sec: BotTabSection) => openBot?.(props.botId, sec), [openBot, props.botId]);
  const onFocusChat = useCallback(() => openBot?.(props.botId), [openBot, props.botId]);
  const onPrefillChat = useCallback(
    (sessionId: string, text: string) => {
      if (!memory) return;
      if (sessionId) prefillComposer(memory, sessionTab(sessionId), text);
      prefillComposer(memory, botTab(props.botId), text);
    },
    [memory, props.botId],
  );
  const onClose = useCallback(() => dropTab?.(props.tab), [dropTab, props.tab]);

  return (
    <Suspense fallback={null}>
      <BotTabView
        key={props.section ? `${props.botId}:${props.section}` : props.botId}
        botId={props.botId}
        section={props.section}
        tab={props.tab}
        renderChat={renderBotChat}
        onOpenSection={openBot ? onOpenSection : undefined}
        onFocusChat={openBot ? onFocusChat : undefined}
        onPrefillChat={memory ? onPrefillChat : undefined}
        onClose={props.tab === "chat" ? undefined : dropTab ? onClose : undefined}
      />
    </Suspense>
  );
}

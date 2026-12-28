import { sessionRoot, type TurnChanges } from "@octo/agent-client";
import { useCallback, useMemo, useState } from "react";
import { earlierRequestLabel } from "../../lib/v7/changes";
import { useApp, useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";
import { useSessionScope } from "../../state/session";
import { PanelEmpty } from "../primitives/Panel";
import { ChangesView, type ChangesViewProps } from "./ChangesView";
import type { ChangesApi } from "./useChanges";
import { useV7Events } from "./useV7Events";

const LABEL_MAX = 60;

export type ChangesTabProps = Pick<
  ChangesViewProps,
  "loadMonaco" | "focusTurn" | "focusFile" | "onShowAll" | "hideFocusBar" | "onAddComment" | "commentsFor" | "onOpenFile" | "purpose" | "floatingComposer"
> & {
  focusSeq?: number;
};

/**
 * Dock tab (v7 §1, decision 47): what the agents changed in the open project (or focused session). Binds
 * `listChanges` / `getChange` / `revertChange` and reloads on `change.recorded`. Says so when the harness predates them.
 */
export function ChangesTab(props: ChangesTabProps) {
  const bridge = useAppBridge();
  const scope = useSessionScope();
  if (!bridge.listChanges || !bridge.getChange || !bridge.revertChange) {
    return (
      <PanelEmpty title="Changes aren't available">
        This version of Octo&apos;s local service does not record changes. Update it to review what agents changed.
      </PanelEmpty>
    );
  }
  return <Live key={scope?.sessionId ?? ""} {...props} />;
}

function Live({ focusSeq = 0, ...props }: ChangesTabProps) {
  const { bridge, theme } = useApp();
  const { projectId, project, state } = useProject();
  const [recorded, setRecorded] = useState(0);
  useV7Events((e) => {
    if (e.type === "change.recorded" || e.type === "turn.finished") setRecorded((n) => n + 1);
  });
  const api = useMemo<ChangesApi>(
    () => ({
      listChanges: () => bridge.listChanges?.(projectId) ?? Promise.resolve([]),
      getChange: (id) => bridge.getChange?.(projectId, id) ?? Promise.reject(new Error("Octo's local service cannot show this change")),
      revertChange: (id) => bridge.revertChange?.(projectId, id) ?? Promise.reject(new Error("Octo's local service cannot revert this change")),
    }),
    [bridge, projectId],
  );
  const scope = useSessionScope();
  const rootId = (scope?.sessionId ? sessionRoot(state, scope.sessionId) : "") || project?.orchestrator_agent_id;
  const messages = rootId ? state.messages[rootId] : undefined;
  // A turn is the id of the user message that started it: index its first words once so rendering every turn stays O(1).
  const turnLabels = useMemo(() => {
    const map = new Map<number, string>();
    if (!messages) return map;
    for (const m of messages) {
      const text = m.content.find((b) => b.type === "text");
      const line = text && "text" in text ? text.text.replace(/\s+/g, " ").trim() : "";
      if (line) map.set(m.id, line.length > LABEL_MAX ? `${line.slice(0, LABEL_MAX - 1)}…` : line);
    }
    return map;
  }, [messages]);
  const turnLabel = useCallback((turn: TurnChanges) => turnLabels.get(turn.turn_id) ?? earlierRequestLabel(turn, Date.now()), [turnLabels]);
  return <ChangesView api={api} theme={theme} refreshKey={recorded + focusSeq} turnLabel={turnLabel} {...props} />;
}

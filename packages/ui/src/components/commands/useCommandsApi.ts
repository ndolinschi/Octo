import { useMemo } from "react";
import { commandsApi, type CommandsApi } from "../../lib/commands/api";
import { useLatest } from "../../lib/hooks";
import { useAppBridge } from "../../state/app";
import { useOptionalCode } from "../../state/code";
import { useProject } from "../../state/project";

/** The command methods of the bridge for the open project, or null when the bridge has none (decision 68). */
export function useCommandsApi(): CommandsApi | null {
  const bridge = useAppBridge();
  const { projectId } = useProject();
  const workspaceIdRef = useLatest(useOptionalCode()?.workspaceId);
  return useMemo(() => {
    const base = commandsApi(bridge, projectId);
    if (!base) return null;
    return {
      ...base,
      suggestions: (options) => {
        const workspaceId = options && "workspaceId" in options ? options.workspaceId : workspaceIdRef.current;
        return base.suggestions(workspaceId ? { workspaceId } : undefined);
      },
      run: (name, options) => {
        if (typeof options === "string") return base.run(name, options);
        if (options?.reviewId) return base.run(name, options);
        const workspaceId = options && "workspaceId" in options ? options.workspaceId : workspaceIdRef.current;
        return base.run(name, workspaceId ? { ...options, workspaceId } : options);
      },
    };
  }, [bridge, projectId, workspaceIdRef]);
}

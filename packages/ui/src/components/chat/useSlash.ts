import { useHost } from "../../state/host";
import type { SlashCommands } from "@octo/agent-client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { disabledSlashCommands } from "../../lib/slash";
import { ON_YOUR_COMPUTER, slashLocked } from "../../lib/remoteDevice";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";
import { useSessionScope } from "../../state/session";
import { useTabFlags } from "../../state/tabFlags";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import type { ComposerMode } from "./composerMode";
import { useInlineNotes } from "./notesContext";

/** Fetches the runner's chunk (called when `/` opens the menu), so the first command does not wait for the network. */
export function preloadSlashRunner(): void {
  // A failed fetch is retried by the real `import()` when a command runs, which reports it.
  void import("./slashRun").catch(() => undefined);
  void import("../../lib/slashCommands").catch(() => undefined);
}

/** The commands of the open project (`getSlashCommands`), refetched on `slash_commands.updated`; null until known or without the endpoint. */
export function useSlashCommands(): SlashCommands | null {
  const bridge = useAppBridge();
  const { projectId, project, onEvent } = useProject();
  const tabFlags = useTabFlags();
  const disabled = useMemo(() => disabledSlashCommands(tabFlags), [tabFlags]);
  const device = useHost().remoteDevice;
  const orchestrator = project?.models.orchestrator ?? "";
  const [commands, setCommands] = useState<SlashCommands | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let alive = true;
    void bridge.getSlashCommands?.(projectId).then(
      (c) => alive && setCommands(c),
      // Not loaded: the menu shows the commands the UI runs itself, and a later `slash_commands.updated` asks again.
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [bridge, projectId, orchestrator, round]);
  useEffect(() => onEvent((e) => e.type === "slash_commands.updated" && setRound((n) => n + 1)), [onEvent]);
  return useMemo(() => {
    if (!bridge.getSlashCommands || !commands) return null;
    // A locked command stays runnable (so typing it is not sent to the model); its row says where it works.
    const octo = commands.octo.filter((c) => !disabled.has(c.name)).map((c) => (slashLocked(device, c.name) ? { ...c, description: ON_YOUR_COMPUTER } : c));
    return { ...commands, octo };
  }, [bridge.getSlashCommands, commands, disabled, device]);
}

/**
 * Runs an Octo slash command (B11): the host action or the endpoint named by the command, with what it leaves in the
 * conversation as inline notes. Returns false when the name is not one it knows (the text is then sent as typed).
 */
export function useSlashRunner(ctx: { mode: ComposerMode | null | undefined; openModel(query: string): void }) {
  const bridge = useAppBridge();
  const { projectId, project } = useProject();
  const tabFlags = useTabFlags();
  const ws = useOptionalWorkspace();
  const scope = useSessionScope();
  const notes = useInlineNotes();
  const push = notes?.push;
  const rewindLast = notes?.rewindLast;
  const { mode, openModel } = ctx;
  const memoryBlocked = project?.memory?.auto_memory === "blocked";
  const device = useHost().remoteDevice;
  return useCallback(
    async (name: string, args: string): Promise<boolean> => {
      // The runner (compact, export, remember ...) loads with the first command, not with the composer.
      const { runSlash } = await import("./slashRun");
      return runSlash(
        {
          bridge,
          projectId,
          mode,
          openModel,
          push,
          rewindLast,
          openTool: (t) => ws?.openTool(t),
          toolDisabled: (t) => !tabFlags[t],
          openSettings: () => ws?.openSettings(),
          // Decision 96: `/clear` makes a new session; this conversation follows it.
          onCleared: scope ? (next) => scope.follow(next) : undefined,
          memoryBlocked,
          device,
        },
        name,
        args,
      );
    },
    [bridge, projectId, tabFlags, ws, scope, push, rewindLast, mode, openModel, memoryBlocked, device],
  );
}

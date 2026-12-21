import "@xterm/xterm/css/xterm.css";
import type { ProjectSession } from "@octo/agent-client";
import { Eraser, GitBranch, Plus, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { mayChangeProject, ON_YOUR_COMPUTER } from "../../lib/remoteDevice";
import { sessionWorkspaceLabel } from "../../lib/sessions/current";
import { useAppBridge } from "../../state/app";
import { useOptionalCode } from "../../state/code";
import { useHost } from "../../state/host";
import { useProject } from "../../state/project";
import { onTerminalCommand, takeTerminalCommand } from "../../state/terminalRun";
import type { TabId } from "../../state/workspace/layout";
import { MOD, useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import type { MenuItem } from "../primitives/Menu";
import { MenuButton } from "../primitives/MenuButton";
import { Notice } from "../primitives/Notice";
import { Panel, PanelEmpty } from "../primitives/Panel";
import { StateGlyph } from "../primitives/StateGlyph";
import { PanelPurpose } from "../shared/PanelPurpose";
import { getManagedTerminal, type TerminalStatus } from "./sessionStore";
import { useTerminalSurface } from "./useTerminalSurface";

const STATUS_WORD: Record<TerminalStatus, string> = { connecting: "Connecting", running: "Running", exited: "Exited", error: "Not running" };

function workspaceLabel(sessions: readonly ProjectSession[], workspaceId: string | undefined): string | null {
  if (!workspaceId || workspaceId === "shared") return null;
  const match = sessions.find((s) => s.workspace?.id === workspaceId);
  return match ? (sessionWorkspaceLabel(match) ?? "Worktree") : "Worktree";
}

export default function TerminalTab(props: { tab: TabId; terminalId: string }) {
  const bridge = useAppBridge();
  const host = useHost();
  const { remoteDevice } = host;
  const { project, projectId, state: projectState, synced } = useProject();
  const code = useOptionalCode();
  const ws = useOptionalWorkspace();
  const canRunLocal = mayChangeProject(remoteDevice);

  const folders = useMemo(() => (code && code.folders.length > 0 ? code.folders : (project?.folders ?? [])), [code, project?.folders]);
  const defaultFolder = folders[0]?.label ?? "";
  const focusedWs = code?.workspaceId;
  const pinnedSessionId = ws?.terminalSessionId(props.terminalId) ?? null;
  const pinnedSession = pinnedSessionId ? projectState.sessions.list.find((s) => s.id === pinnedSessionId) : undefined;
  const waitingPinned = pinnedSessionId !== null && pinnedSession === undefined && synced === 0;
  const initialWs = pinnedSession
    ? pinnedSession.workspace?.kind === "worktree"
      ? pinnedSession.workspace.id
      : undefined
    : waitingPinned
      ? undefined
      : focusedWs;

  const entry = useMemo(
    () => getManagedTerminal(projectId, props.terminalId, defaultFolder, initialWs),
    [projectId, props.terminalId, defaultFolder, initialWs],
  );
  const snap = useSyncExternalStore(entry.subscribe, entry.snapshot);

  const hostRef = useRef<HTMLDivElement>(null);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const ctrlRef = useRef(false);
  const clearCtrl = useCallback(() => {
    ctrlRef.current = false;
    setCtrlArmed(false);
  }, []);
  const toggleCtrl = useCallback(() => {
    setCtrlArmed((prev) => {
      const next = !prev;
      ctrlRef.current = next;
      return next;
    });
    host.haptic?.("selection");
  }, [host]);
  const ready = canRunLocal && !!bridge.openTerminal && folders.length > 0 && !waitingPinned;
  const surface = useTerminalSurface({
    hostRef,
    entry,
    bridge,
    enabled: ready,
    defaultFolder,
    ctrlRef,
    onCtrlConsume: clearCtrl,
  });
  const sendKey = useCallback(
    (seq: string) => {
      if (ctrlRef.current) clearCtrl();
      entry.write(seq);
      host.haptic?.("selection");
      surface.focus();
    },
    [clearCtrl, entry, host, surface],
  );
  const pasteClipboard = useCallback(() => {
    const clip = typeof navigator !== "undefined" ? (navigator as Navigator & { clipboard?: Clipboard }).clipboard : undefined;
    if (!clip) return;
    void clip
      .readText()
      .then((text) => {
        if (text) {
          if (ctrlRef.current) clearCtrl();
          entry.write(text);
          host.haptic?.("selection");
          surface.focus();
        }
      })
      .catch(() => {});
  }, [clearCtrl, entry, host, surface]);
  const visible = ws ? ws.isVisible(props.tab) : true;

  // Run commands queued from Markdown shell code blocks once this visible terminal's shell is running.
  useEffect(() => {
    if (!ready || !visible || snap.status !== "running") return;
    const flush = () => {
      const cmd = takeTerminalCommand();
      if (!cmd) return;
      entry.write(`${cmd}\n`);
      surface.focus();
    };
    flush();
    return onTerminalCommand(flush);
  }, [ready, visible, snap.status, entry, surface]);

  const restart = useCallback(
    (nextFolder?: string, nextWorkspaceId?: string | null) => {
      const { cols, rows } = surface.resetForRestart();
      entry.clearHistory();
      if (nextWorkspaceId === null) ws?.unbindTabSession(props.tab);
      const targetWs = nextWorkspaceId !== undefined ? nextWorkspaceId : (snap.workspaceId ?? null);
      entry.start(bridge, cols, rows, nextFolder ?? (snap.folder || defaultFolder), targetWs);
      surface.focus();
    },
    [bridge, defaultFolder, entry, props.tab, snap.folder, snap.workspaceId, surface, ws],
  );

  const clearScreen = useCallback(() => {
    entry.clearHistory();
    surface.clear();
  }, [entry, surface]);

  const sessions = projectState.sessions.list;
  const pinnedWs = snap.workspaceId;
  const pinnedLabel = workspaceLabel(sessions, pinnedWs);
  const focusedLabel = workspaceLabel(sessions, focusedWs);
  const wsDiffers = pinnedWs !== focusedWs;

  const worktreeChoices = useMemo(() => {
    const seen = new Map<string, string>();
    for (const s of sessions) {
      if (s.workspace?.kind !== "worktree") continue;
      if (!seen.has(s.workspace.id)) seen.set(s.workspace.id, sessionWorkspaceLabel(s) ?? "Worktree");
    }
    if (pinnedWs && !seen.has(pinnedWs)) seen.set(pinnedWs, pinnedLabel ?? "Worktree");
    if (focusedWs && !seen.has(focusedWs)) seen.set(focusedWs, focusedLabel ?? "Worktree");
    return [...seen.entries()].map(([id, label]) => ({ id, label }));
  }, [sessions, pinnedWs, pinnedLabel, focusedWs, focusedLabel]);

  const hasWorktreeContext = pinnedWs !== undefined || focusedWs !== undefined || worktreeChoices.length > 0;
  const activeFolder = snap.folder || defaultFolder;
  const folderItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (folders.length > 1) {
      for (const f of folders) {
        items.push({
          id: f.label,
          label: f.label,
          checked: f.label === activeFolder,
          run: () => {
            if (f.label !== activeFolder) restart(f.label);
          },
        });
      }
    }
    if (hasWorktreeContext) {
      if (folders.length > 1) items.push({ id: "sep-ws", separator: true });
      items.push({ id: "cap-ws", caption: "Workspace" });
      items.push({
        id: "ws:shared",
        label: "Main checkout",
        checked: pinnedWs === undefined,
        ...(focusedWs === undefined ? { detail: "Active" } : {}),
        run: () => {
          if (pinnedWs !== undefined) restart(activeFolder, null);
        },
      });
      for (const w of worktreeChoices) {
        items.push({
          id: `ws:${w.id}`,
          label: w.label,
          icon: GitBranch,
          checked: pinnedWs === w.id,
          ...(focusedWs === w.id ? { detail: "Active" } : {}),
          run: () => {
            if (pinnedWs !== w.id) restart(activeFolder, w.id);
          },
        });
      }
    }
    return items;
  }, [folders, activeFolder, hasWorktreeContext, pinnedWs, focusedWs, worktreeChoices, restart]);
  const statusTip = `${STATUS_WORD[snap.status]}${snap.pid > 0 && snap.status === "running" ? ` · PID ${snap.pid}` : ""}`;

  return (
    <div
      data-terminal-tab
      tabIndex={-1}
      onMouseDown={(e) => {
        if (ready && e.target === e.currentTarget) surface.focus();
      }}
      className="flex h-full min-h-0 flex-1 flex-col outline-none"
    >
      <Panel
        name="terminal"
        title="Terminal"
        lead={
          <>
            <PanelPurpose tool="terminal" />
            {ready && (
              <div className="flex min-w-0 items-center gap-2">
                {/* Work-surface polish item 10: the PID lives in the status glyph's tooltip, not in the bar. */}
                <span role="img" aria-label={statusTip} title={statusTip} className="grid size-4 shrink-0 place-items-center">
                  {snap.status === "running" ? (
                    <span className="size-2 rounded-full bg-ok" />
                  ) : (
                    <StateGlyph state={snap.status === "connecting" ? "working" : snap.status === "error" ? "failed" : "stopped"} />
                  )}
                </span>
                <span className="font-mono text-xs font-medium text-fg">{snap.shell || "shell"}</span>
                {folders.length > 1 || hasWorktreeContext ? (
                  <MenuButton label={hasWorktreeContext ? "Folder and workspace" : "Working folder"} text={activeFolder} items={folderItems} />
                ) : (
                  <span className="truncate font-mono text-xs text-fg-2">{activeFolder}</span>
                )}
                {pinnedLabel && (
                  <span
                    data-terminal-worktree={pinnedWs}
                    title={snap.cwd ? `Worktree ${pinnedLabel} · ${snap.cwd}` : `Worktree: ${pinnedLabel}`}
                    className="inline-flex max-w-44 min-w-0 items-center gap-1 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-xs text-fg-2"
                  >
                    <Glyph icon={GitBranch} size={12} className="shrink-0 text-fg-3" />
                    <span className="truncate">{pinnedLabel}</span>
                  </span>
                )}
              </div>
            )}
          </>
        }
        actions={
          ready ? (
            <>
              {wsDiffers && (
                <Button
                  variant="quiet"
                  size="sm"
                  icon={GitBranch}
                  data-terminal-switch-worktree
                  title={focusedLabel ? `Restart terminal in worktree ${focusedLabel}` : "Restart terminal in main checkout"}
                  onClick={() => restart(activeFolder, focusedWs ?? null)}
                  className="max-w-44"
                >
                  <span className="truncate">{focusedLabel ? `Use ${focusedLabel}` : "Use main"}</span>
                </Button>
              )}
              <IconButton icon={Eraser} label="Clear terminal" size="sm" onClick={clearScreen} />
              <IconButton icon={RotateCw} label="Restart terminal" size="sm" onClick={() => restart()} />
              {ws !== null && (
                <IconButton
                  icon={Plus}
                  label="New terminal tab"
                  size="sm"
                  shortcut={`${MOD}⇧\``}
                  onClick={() => ws.openTerminal({ newTab: true, folder: activeFolder })}
                />
              )}
            </>
          ) : undefined
        }
        notice={
          ready && (snap.error !== null || snap.status === "exited") ? (
            <Notice
              tone={snap.error !== null ? "error" : "info"}
              action={
                <Button variant="secondary" size="sm" onClick={() => restart()}>
                  Restart
                </Button>
              }
            >
              {snap.error ?? `Process exited (code ${snap.exitCode ?? 0}). Press Enter or Restart to open a new shell.`}
            </Notice>
          ) : undefined
        }
      >
        {!canRunLocal ? (
          <PanelEmpty title="Terminal runs on your computer">{ON_YOUR_COMPUTER}</PanelEmpty>
        ) : !bridge.openTerminal ? (
          <PanelEmpty title="Terminal unavailable">Update Octo&apos;s local service to open interactive terminals.</PanelEmpty>
        ) : folders.length === 0 ? (
          <PanelEmpty
            title="No project folder"
            actions={
              ws ? (
                <Button variant="secondary" size="sm" onClick={ws.openSettings}>
                  Project settings
                </Button>
              ) : undefined
            }
          >
            Add a folder to this project to open an interactive shell in it.
          </PanelEmpty>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            <div data-terminal-screen onClick={() => surface.focus()} className="min-h-0 flex-1 overflow-hidden p-2">
              <div ref={hostRef} data-audit-ignore className="h-full w-full" />
            </div>
            <div
              data-terminal-touchbar
              role="toolbar"
              aria-label="Terminal keys"
              className="hidden shrink-0 items-center gap-1 overflow-x-auto border-t border-line bg-panel px-2 py-1.5 touch:flex"
            >
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x1b")}>
                Esc
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\t")}>
                Tab
              </Button>
              <Button
                size="xs"
                variant={ctrlArmed ? "primary" : "secondary"}
                aria-pressed={ctrlArmed}
                onPointerDown={(e) => e.preventDefault()}
                onClick={toggleCtrl}
              >
                Ctrl
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x03")}>
                ^C
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x04")}>
                ^D
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x0c")}>
                ^L
              </Button>
              <Button size="xs" variant="secondary" aria-label="Up arrow" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x1b[A")}>
                ↑
              </Button>
              <Button size="xs" variant="secondary" aria-label="Down arrow" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x1b[B")}>
                ↓
              </Button>
              <Button size="xs" variant="secondary" aria-label="Left arrow" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x1b[D")}>
                ←
              </Button>
              <Button size="xs" variant="secondary" aria-label="Right arrow" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("\x1b[C")}>
                →
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("|")}>
                |
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("/")}>
                /
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={() => sendKey("~")}>
                ~
              </Button>
              <Button size="xs" variant="secondary" onPointerDown={(e) => e.preventDefault()} onClick={pasteClipboard}>
                Paste
              </Button>
            </div>
          </div>
        )}
      </Panel>
    </div>
  );
}

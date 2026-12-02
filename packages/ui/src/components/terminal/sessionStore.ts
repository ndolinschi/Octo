import type { Bridge, TerminalSession } from "@octo/agent-client";
import { errorMessage } from "../../lib/format";
import { getTerminalTabState, onTerminalTabClosed, terminalTabName, updateTerminalTabState } from "../../state/terminalTabs";
import { terminalOrdinals } from "./ordinals";

const MAX_HISTORY_BYTES = 128 * 1024;

export type TerminalStatus = "connecting" | "running" | "exited" | "error";

const normWorkspaceId = (id?: string | null): string | undefined => (id && id !== "shared" ? id : undefined);

export type TerminalSnapshot = {
  status: TerminalStatus;
  shell: string;
  folder: string;
  cwd: string;
  pid: number;
  exitCode: number | null;
  error: string | null;
  workspaceId?: string;
};

export type ManagedTerminal = {
  snapshot(): TerminalSnapshot;
  history(): readonly Uint8Array[];
  subscribe(listener: () => void): () => void;
  onOutput(listener: (chunk: Uint8Array) => void): () => void;
  start(bridge: Bridge, cols: number, rows: number, nextFolder?: string, nextWorkspaceId?: string | null): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  clearHistory(): void;
};

type InternalEntry = {
  projectId: string;
  terminalId: string;
  session: TerminalSession | null;
  unsubOutput: (() => void) | null;
  unsubExit: (() => void) | null;
  gen: number;
  snap: TerminalSnapshot;
  chunks: Uint8Array[];
  bytes: number;
  listeners: Set<() => void>;
  outputListeners: Set<(chunk: Uint8Array) => void>;
  /** The last size the view asked for: the tab starts the shell from an estimate before xterm is built, and the fit that
   * follows may land while the session is still connecting. */
  size: { cols: number; rows: number };
  /** The last size acknowledged/sent to the active PTY session, to avoid duplicate resize RPCs. */
  sentSize: { cols: number; rows: number } | null;
  api: ManagedTerminal;
};

const entries = new Map<string, InternalEntry>();

function disposeSession(entry: InternalEntry) {
  entry.gen += 1;
  entry.unsubOutput?.();
  entry.unsubExit?.();
  entry.unsubOutput = null;
  entry.unsubExit = null;
  const prev = entry.session;
  entry.session = null;
  entry.sentSize = null;
  if (prev) {
    void prev.close().catch(() => undefined);
  }
}

/** Item 15: numbers the project's terminal tabs that share a name, in the order they were opened (this map's), in their tab state. */
function renumber(projectId: string) {
  const mine = [...entries.values()].filter((e) => e.projectId === projectId);
  const numbers = terminalOrdinals(mine.map((e) => terminalTabName(getTerminalTabState(projectId, e.terminalId))));
  mine.forEach((e, i) => updateTerminalTabState(projectId, e.terminalId, { ordinal: numbers[i] ?? 0 }));
}

onTerminalTabClosed((projectId, terminalId) => {
  const key = `${projectId}:${terminalId}`;
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  disposeSession(entry);
  renumber(projectId);
});

export function getManagedTerminal(projectId: string, terminalId: string, defaultFolder: string, defaultWorkspaceId?: string): ManagedTerminal {
  const key = `${projectId}:${terminalId}`;
  const existing = entries.get(key);
  if (existing) {
    // Pin an initial worktree workspace if the terminal has not started yet and has no workspace pinned.
    const nextWs = normWorkspaceId(defaultWorkspaceId);
    if (existing.gen === 0 && !existing.snap.workspaceId && nextWs) {
      existing.snap = { ...existing.snap, workspaceId: nextWs };
    }
    return existing.api;
  }

  const meta = getTerminalTabState(projectId, terminalId);
  const initialFolder = meta.folder || defaultFolder;
  const initialWorkspaceId = normWorkspaceId(meta.workspaceId ?? defaultWorkspaceId);

  const entry: InternalEntry = {
    projectId,
    terminalId,
    session: null,
    unsubOutput: null,
    unsubExit: null,
    gen: 0,
    snap: {
      status: "connecting",
      shell: meta.shell,
      folder: initialFolder,
      cwd: "",
      pid: 0,
      exitCode: null,
      error: null,
      ...(initialWorkspaceId ? { workspaceId: initialWorkspaceId } : {}),
    },
    chunks: [],
    bytes: 0,
    listeners: new Set(),
    outputListeners: new Set(),
    size: { cols: 80, rows: 24 },
    sentSize: null,
    api: null as unknown as ManagedTerminal,
  };

  const notify = () => {
    entry.listeners.forEach((fn) => fn());
  };

  const appendChunk = (chunk: Uint8Array) => {
    entry.chunks.push(chunk);
    entry.bytes += chunk.byteLength;
    while (entry.bytes > MAX_HISTORY_BYTES && entry.chunks.length > 1) {
      const removed = entry.chunks.shift();
      if (removed) entry.bytes -= removed.byteLength;
    }
    entry.outputListeners.forEach((fn) => fn(chunk));
  };

  entry.api = {
    snapshot: () => entry.snap,
    history: () => entry.chunks,
    subscribe: (listener) => {
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    onOutput: (listener) => {
      entry.outputListeners.add(listener);
      return () => {
        entry.outputListeners.delete(listener);
      };
    },
    start: (bridge, cols, rows, nextFolder, nextWorkspaceId) => {
      if (!bridge.openTerminal) {
        entry.snap = { ...entry.snap, status: "error", error: "Octo's local service does not support terminals." };
        notify();
        return;
      }
      const explicitRestart = nextFolder !== undefined || nextWorkspaceId !== undefined;
      if (!explicitRestart && (entry.session !== null || (entry.gen > 0 && entry.snap.status === "connecting"))) {
        return;
      }
      disposeSession(entry);
      const folder = nextFolder ?? (entry.snap.folder || defaultFolder);
      const wsId = nextWorkspaceId !== undefined ? normWorkspaceId(nextWorkspaceId) : normWorkspaceId(entry.snap.workspaceId ?? defaultWorkspaceId);
      const myGen = entry.gen;
      const { workspaceId: _prevWs, ...restSnap } = entry.snap;
      void _prevWs;
      entry.snap = {
        ...restSnap,
        status: "connecting",
        folder,
        pid: 0,
        exitCode: null,
        error: null,
        ...(wsId ? { workspaceId: wsId } : {}),
      };
      updateTerminalTabState(projectId, terminalId, {
        folder,
        workspaceId: wsId,
        ...(nextWorkspaceId !== undefined && !wsId ? { sessionId: undefined } : {}),
      });
      renumber(projectId);
      notify();
      entry.size = { cols, rows };

      bridge
        .openTerminal(projectId, {
          folder,
          cols: Math.max(20, cols),
          rows: Math.max(5, rows),
          ...(wsId ? { workspaceId: wsId } : {}),
        })
        .then((session) => {
          if (entry.gen !== myGen) {
            void session.close().catch(() => undefined);
            return;
          }
          entry.session = session;
          const resolvedWs = normWorkspaceId(session.workspace_id ?? wsId);
          entry.snap = {
            status: "running",
            shell: session.shell,
            folder: session.folder || folder,
            cwd: session.cwd,
            pid: session.pid,
            exitCode: null,
            error: null,
            ...(resolvedWs ? { workspaceId: resolvedWs } : {}),
          };
          updateTerminalTabState(projectId, terminalId, {
            shell: session.shell,
            folder: session.folder || folder,
            workspaceId: resolvedWs,
          });
          renumber(projectId);
          entry.sentSize = { cols: Math.max(20, cols), rows: Math.max(5, rows) };
          const { size } = entry;
          if (size.cols !== cols || size.rows !== rows) entry.api.resize(size.cols, size.rows);
          entry.unsubOutput = session.onOutput((chunk) => {
            if (entry.gen !== myGen) return;
            appendChunk(chunk);
          });
          entry.unsubExit = session.onExit((exit) => {
            if (entry.gen !== myGen) return;
            entry.session = null;
            entry.snap = {
              ...entry.snap,
              status: "exited",
              pid: 0,
              exitCode: exit.code,
            };
            notify();
          });
          notify();
        })
        .catch((err: unknown) => {
          if (entry.gen !== myGen) return;
          entry.snap = {
            ...entry.snap,
            status: "error",
            pid: 0,
            error: errorMessage(err),
          };
          notify();
        });
    },
    write: (data) => {
      if (!entry.session) return;
      void entry.session.write(data).catch(() => undefined);
    },
    resize: (cols, rows) => {
      if (cols < 2 || rows < 1) return;
      entry.size = { cols, rows };
      if (!entry.session) return;
      if (entry.sentSize?.cols === cols && entry.sentSize.rows === rows) return;
      entry.sentSize = { cols, rows };
      void entry.session.resize(cols, rows).catch(() => undefined);
    },
    clearHistory: () => {
      entry.chunks = [];
      entry.bytes = 0;
    },
  };

  entries.set(key, entry);
  return entry.api;
}

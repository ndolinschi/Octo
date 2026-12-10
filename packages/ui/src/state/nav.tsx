import { useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createRequiredContext } from "../lib/context";
import type { BotTabSection, Layout, TabId, ToolTab } from "./workspace/layout";

/** A request (orchestrator user message) in one project. */
export type TurnRef = { projectId: string; messageId: number };

type Listener = (turn: TurnRef) => void;

/** A tool tab to open when a project's workspace mounts (Home's Tokens card opens Usage over all projects). */
export type ToolRequest = { projectId: string; tool: "usage"; scope: "project" | "all" };

/** A bot-specific dock tab to open once the bots workspace mounts (e.g. clicking Configure in Settings → Bots). */
export type BotSectionRequest = { botId: string; section: BotTabSection };

/** A plugin dock panel to open once a workspace mounts (e.g. from Settings → Plugins). */
export type PluginPanelRequest = { pluginId: string; viewId: string };

/** Resolved project and session of the currently mounted workspace (null when no workspace is mounted). */
export type ActiveWorkspaceRef = { projectId: string; sessionId: string | null };

/** One palette row offered by the open workspace (tabs and tab actions). */
/** `search`: text that is searched but not shown (a tool's purpose). */
export type WorkspaceCommand = { id: string; label: string; detail?: string; search?: string; shortcut?: string; run(): void };

/** What the palette's workspace rows need from the open workspace (`workspace/paletteCommands`). */
export type PaletteWorkspace = {
  layout: Layout;
  narrow: boolean;
  memoryBlocked?: boolean;
  toolEnabled?(tool: ToolTab): boolean;
  openTool(tool: ToolTab): void;
  /** The bot currently focused in this workspace (active bot tab or active session on `__bots__`), if any. */
  activeBotId?: string | null;
  openBot?(botId: string, section?: BotTabSection): void;
  openPicker(): void;
  canMoveToOtherSide(tab: TabId): boolean;
  moveToOtherSide(tab: TabId): void;
  canSplitRight(tab: TabId): boolean;
  splitRight(tab: TabId): void;
  canClose?(tab: TabId): boolean;
  requestClose(tabs: TabId[]): void;
  closeOthers(tab: TabId): void;
  equalize(): void;
  activate(tab: TabId): void;
  /** The name of a tab that has no button in the strip now (hidden in "All tabs"): what the strip would show. */
  tabName?(tab: TabId): string | undefined;
};

/** What the open project workspace lets the shell (palette) do. */
export type WorkspaceApi = {
  openAgent(agentId: string): void;
  focusChat(): void;
  /** Opens (or focuses) a tool tab, e.g. the sidebar's Review row. */
  openTool(tool: ToolTab): void;
  /** Decision 96: a main session in a tab of its own (the sidebar's "Open in new tab"). */
  openSession(sessionId: string): void;
  /** Switches the active conversation to `sessionId`. */
  showSession?(sessionId: string): void;
  /** Closes `tab` immediately without confirmation (e.g. when its session was deleted). */
  dropTab?(tab: TabId): void;
  /** Opens a project file in the editor, optionally scrolling to 1-based `line`. */
  openFile?(folder: string, path: string, line?: number): void;
  /** Opens a bot tab (`bot:<botId>` or `bot:<botId>:<section>`) in the current project's dock. */
  openBot?(botId: string, section?: BotTabSection): void;
  /** Closes every dock tab for a bot (`bot:<id>` and `bot:<id>:config|routines|library`). */
  closeBotTabs?(botId: string): void;
  /** Opens a runtime plugin dock panel (`plugin:<pluginId>:<viewId>`). */
  openPlugin?(pluginId: string, viewId: string): void;
  /** Closes plugin dock tabs for `pluginId` (or a specific `viewId`). */
  closePluginTabs?(pluginId: string, viewId?: string): void;
  /** Active non-shared worktree workspace id for the focused session, if any. */
  workspaceId?(): string | undefined;
  /** The workspace as it is now, for the palette's tab actions and tab rows (`workspace/paletteCommands`). */
  current(): PaletteWorkspace;
};

/**
 * Stable cross-cutting actions between the shell (sidebar, palette) and the open workspace.
 * Kept apart from `NavState` so components that only act never re-render on scroll.
 */
type NavActions = {
  /** Ask the conversation to scroll to a request; kept until a conversation takes it. */
  requestTurn(turn: TurnRef): void;
  /** Takes (and clears) the pending request for this project, if any. */
  takePendingTurn(projectId: string): TurnRef | null;
  onTurnRequest(listener: Listener): () => void;
  clearPendingTurn(): void;
  setViewTurn(turn: TurnRef | null): void;
  /** The request at the top of the open conversation now (for a handler; `useNavState` to render it). */
  viewTurn(): TurnRef | null;
  onViewTurn(listener: () => void): () => void;
  /** Ask the next workspace of this project to open a tool tab; kept until that workspace takes it. */
  requestTool(request: ToolRequest): void;
  takePendingTool(projectId: string): ToolRequest | null;
  /** Ask the bots workspace to open a bot-specific Config/Routines/Library dock tab on mount. */
  requestBotSection(botId: string, section: BotTabSection): void;
  takePendingBotSection(): BotSectionRequest | null;
  /** Ask the next mounted workspace to open a plugin dock panel on mount. */
  requestPluginPanel(request: PluginPanelRequest): void;
  takePendingPluginPanel(): PluginPanelRequest | null;
  /** The open workspace publishes its resolved project and main session id. */
  setWorkspaceSnapshot(snapshot: ActiveWorkspaceRef | null): void;
  workspaceSnapshot(): ActiveWorkspaceRef | null;
  onWorkspaceSnapshot(listener: () => void): () => void;
  /** Settings registers a closer so plugin actions in Settings can reveal the active workspace. */
  setCloseSettings(fn: ((requireWorkspaceTarget?: boolean) => boolean) | null): void;
  closeSettings(requireWorkspaceTarget?: boolean): boolean;
  /** The workspace registers how many unsaved files leaving it would discard. */
  setLeaveGuard(count: (() => number) | null): void;
  unsavedCount(): number;
  /** The open workspace registers itself (for the palette). */
  setWorkspace(api: WorkspaceApi | null): void;
  workspace(): WorkspaceApi | null;
};

type NavState = {
  /** The request whose turn is at the top of the open conversation. */
  viewTurn: TurnRef | null;
};

export const { Provider: NavContextProvider, useRequired: useNav, useOptional: useOptionalNav } = createRequiredContext<NavActions>("useNav");

/**
 * The request in view changes at every turn boundary while the reader scrolls. It is a store, not context state: a context
 * change re-rendered the provider and made React search the whole tree for its readers on each boundary; a store tells only
 * its subscribers (the turn rail).
 */
export function NavProvider({ children }: { children: ReactNode }) {
  const view = useRef<TurnRef | null>(null);
  const viewListeners = useRef(new Set<() => void>());
  const pending = useRef<TurnRef | null>(null);
  const pendingTool = useRef<ToolRequest | null>(null);
  const pendingBotSection = useRef<BotSectionRequest | null>(null);
  const pendingPluginPanel = useRef<PluginPanelRequest | null>(null);
  const wsSnapshot = useRef<ActiveWorkspaceRef | null>(null);
  const wsSnapshotListeners = useRef(new Set<() => void>());
  const settingsCloser = useRef<((requireWorkspaceTarget?: boolean) => boolean) | null>(null);
  const listeners = useRef(new Set<Listener>());
  const guard = useRef<(() => number) | null>(null);
  const workspace = useRef<WorkspaceApi | null>(null);

  const actions = useMemo<NavActions>(
    () => ({
      requestTurn: (turn) => {
        pending.current = turn;
        for (const l of listeners.current) l(turn);
      },
      takePendingTurn: (projectId) => {
        const p = pending.current;
        if (!p || p.projectId !== projectId) return null;
        pending.current = null;
        return p;
      },
      onTurnRequest: (listener) => {
        listeners.current.add(listener);
        return () => {
          listeners.current.delete(listener);
        };
      },
      clearPendingTurn: () => {
        pending.current = null;
      },
      setViewTurn: (turn) => {
        const prev = view.current;
        if (prev?.projectId === turn?.projectId && prev?.messageId === turn?.messageId) return;
        view.current = turn;
        for (const l of viewListeners.current) l();
      },
      viewTurn: () => view.current,
      onViewTurn: (listener) => {
        viewListeners.current.add(listener);
        return () => {
          viewListeners.current.delete(listener);
        };
      },
      requestTool: (request) => {
        pendingTool.current = request;
      },
      takePendingTool: (projectId) => {
        const p = pendingTool.current;
        if (p?.projectId !== projectId) return null;
        pendingTool.current = null;
        return p;
      },
      requestBotSection: (botId, section) => {
        pendingBotSection.current = { botId, section };
      },
      takePendingBotSection: () => {
        const p = pendingBotSection.current;
        pendingBotSection.current = null;
        return p;
      },
      requestPluginPanel: (request) => {
        pendingPluginPanel.current = request;
      },
      takePendingPluginPanel: () => {
        const p = pendingPluginPanel.current;
        pendingPluginPanel.current = null;
        return p;
      },
      setWorkspaceSnapshot: (snapshot) => {
        const prev = wsSnapshot.current;
        if (prev?.projectId === snapshot?.projectId && prev?.sessionId === snapshot?.sessionId) return;
        wsSnapshot.current = snapshot;
        for (const l of wsSnapshotListeners.current) l();
      },
      workspaceSnapshot: () => wsSnapshot.current,
      onWorkspaceSnapshot: (listener) => {
        wsSnapshotListeners.current.add(listener);
        return () => {
          wsSnapshotListeners.current.delete(listener);
        };
      },
      setCloseSettings: (fn) => {
        settingsCloser.current = fn;
      },
      closeSettings: (requireWorkspaceTarget) => settingsCloser.current?.(requireWorkspaceTarget) ?? false,
      setLeaveGuard: (count) => {
        guard.current = count;
      },
      unsavedCount: () => guard.current?.() ?? 0,
      setWorkspace: (api) => {
        workspace.current = api;
      },
      workspace: () => workspace.current,
    }),
    [],
  );
  return <NavContextProvider value={actions}>{children}</NavContextProvider>;
}

const noViewTurn = () => null;
const noSubscription = () => () => undefined;

export function useNavState(): NavState {
  const nav = useOptionalNav();
  const viewTurn = useSyncExternalStore(nav?.onViewTurn ?? noSubscription, nav?.viewTurn ?? noViewTurn);
  return { viewTurn };
}

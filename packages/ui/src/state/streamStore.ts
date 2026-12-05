import type { ActiveTool, Agent, AgentActivity, BridgeEvent, ProjectSession, ProjectState, SideState } from "@octo/agent-client";
import { createContext, useCallback, useContext, useSyncExternalStore } from "react";

type Listener = () => void;
export type SidePending = SideState["pending"];

type AgentMeta = {
  parent_id: string | null;
  session_id?: string | null;
  status: Agent["status"];
};

export type StreamStoreInitial = Partial<
  Pick<ProjectState, "streaming" | "thinking" | "activity" | "activeTools" | "side" | "agents" | "agentOrder" | "sessions">
>;

function addListener(map: Map<string, Set<Listener>>, key: string, listener: Listener): () => void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(listener);
  return () => {
    const cur = map.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) map.delete(key);
  };
}

function notifyKey(map: Map<string, Set<Listener>>, key: string): void {
  const set = map.get(key);
  if (!set) return;
  for (const listener of set) listener();
}

function notifySet(set: Set<Listener>): void {
  if (set.size === 0) return;
  for (const listener of set) listener();
}

function sameActivity(a: AgentActivity | undefined, b: AgentActivity): boolean {
  return a?.kind === b.kind && a.label === b.label && a.tool_use_id === b.tool_use_id;
}

function isEmptyRecord(record: Record<string, unknown>): boolean {
  for (const k in record) {
    if (Object.prototype.hasOwnProperty.call(record, k)) return false;
  }
  return true;
}

/**
 * Per-project external store for high-frequency streaming deltas (`message.delta`, `message.thinking_delta`,
 * `agent.activity`, `tool.updated`, `side.delta`, `side.thinking`, `side.activity`) and live tool state.
 *
 * Consumers subscribe to a single agent or channel via `useSyncExternalStore`, keeping `ProjectProvider`'s
 * React context value referentially identical across streaming tokens so unrelated workspace panes do not re-render.
 */
export class StreamStore {
  private streaming = new Map<string, string>();
  private thinking = new Map<string, string>();
  private activity = new Map<string, AgentActivity>();
  private activeTools = new Map<string, Readonly<Record<string, ActiveTool>>>();
  private sidePending: SidePending = null;
  private agentTick = new Map<string, number>();

  private agentMeta = new Map<string, AgentMeta>();
  private sessionRoots = new Map<string, string>();

  private streamingSubs = new Map<string, Set<Listener>>();
  private hasStreamingSubs = new Map<string, Set<Listener>>();
  private thinkingSubs = new Map<string, Set<Listener>>();
  private hasThinkingSubs = new Map<string, Set<Listener>>();
  private activitySubs = new Map<string, Set<Listener>>();
  private activeToolsSubs = new Map<string, Set<Listener>>();
  private sidePendingSubs = new Set<Listener>();
  private agentSubs = new Map<string, Set<Listener>>();
  private anySubs = new Set<Listener>();

  constructor(initial?: StreamStoreInitial) {
    if (!initial) return;
    if (initial.agents) {
      for (const id of initial.agentOrder ?? Object.keys(initial.agents)) {
        const a = initial.agents[id];
        if (a) this.agentMeta.set(a.id, { parent_id: a.parent_id, session_id: a.session_id ?? null, status: a.status });
      }
    }
    if (initial.sessions) {
      for (const [sid, slice] of Object.entries(initial.sessions.byId)) {
        if (slice.rootAgentId) this.sessionRoots.set(sid, slice.rootAgentId);
      }
    }
    if (initial.streaming) {
      for (const [id, text] of Object.entries(initial.streaming)) {
        if (text) this.streaming.set(id, text);
      }
    }
    if (initial.thinking) {
      for (const [id, text] of Object.entries(initial.thinking)) {
        if (text) this.thinking.set(id, text);
      }
    }
    if (initial.activity) {
      for (const [id, act] of Object.entries(initial.activity)) {
        this.activity.set(id, act);
      }
    }
    if (initial.activeTools) {
      for (const [id, tools] of Object.entries(initial.activeTools)) {
        if (!isEmptyRecord(tools)) this.activeTools.set(id, tools);
      }
    }
    if (initial.side?.pending) {
      this.sidePending = initial.side.pending;
    }
  }

  /* ---------- Snapshots & Imperative Reads ---------- */

  getStreaming = (agentId: string): string => this.streaming.get(agentId) ?? "";
  hasStreaming = (agentId: string): boolean => (this.streaming.get(agentId)?.length ?? 0) > 0;
  getThinking = (agentId: string): string => this.thinking.get(agentId) ?? "";
  hasThinking = (agentId: string): boolean => (this.thinking.get(agentId)?.length ?? 0) > 0;
  getActivity = (agentId: string): AgentActivity | undefined => this.activity.get(agentId);
  getActiveTools = (agentId: string): Readonly<Record<string, ActiveTool>> | undefined => this.activeTools.get(agentId);
  getSidePending = (): SidePending => this.sidePending;
  getAgentVersion = (agentId: string): number => this.agentTick.get(agentId) ?? 0;

  /* ---------- Scoped Subscriptions ---------- */

  subscribeStreaming = (agentId: string, listener: Listener): (() => void) => addListener(this.streamingSubs, agentId, listener);
  subscribeHasStreaming = (agentId: string, listener: Listener): (() => void) => addListener(this.hasStreamingSubs, agentId, listener);
  subscribeThinking = (agentId: string, listener: Listener): (() => void) => addListener(this.thinkingSubs, agentId, listener);
  subscribeHasThinking = (agentId: string, listener: Listener): (() => void) => addListener(this.hasThinkingSubs, agentId, listener);
  subscribeActivity = (agentId: string, listener: Listener): (() => void) => addListener(this.activitySubs, agentId, listener);
  subscribeActiveTools = (agentId: string, listener: Listener): (() => void) => addListener(this.activeToolsSubs, agentId, listener);
  subscribeAgent = (agentId: string, listener: Listener): (() => void) => addListener(this.agentSubs, agentId, listener);

  subscribeSidePending = (listener: Listener): (() => void) => {
    this.sidePendingSubs.add(listener);
    return () => {
      this.sidePendingSubs.delete(listener);
    };
  };

  subscribe = (listener: Listener): (() => void) => {
    this.anySubs.add(listener);
    return () => {
      this.anySubs.delete(listener);
    };
  };

  /* ---------- Mutations & Synchronization ---------- */

  applyBatch(events: readonly BridgeEvent[]): void {
    if (events.length === 0) return;
    const prevStreamNonEmpty = new Map<string, boolean>();
    const prevThinkNonEmpty = new Map<string, boolean>();
    const dirtyStreaming = new Set<string>();
    const dirtyThinking = new Set<string>();
    const dirtyActivity = new Set<string>();
    const dirtyTools = new Set<string>();
    const dirtyAgents = new Set<string>();
    let dirtySide = false;

    for (const event of events) {
      switch (event.type) {
        case "message.delta": {
          const id = event.agent_id;
          const prev = this.streaming.get(id) ?? "";
          if (!prevStreamNonEmpty.has(id)) prevStreamNonEmpty.set(id, prev.length > 0);
          if (event.text !== "") {
            this.streaming.set(id, prev + event.text);
            dirtyStreaming.add(id);
            dirtyAgents.add(id);
          }
          break;
        }
        case "message.thinking_delta": {
          const id = event.agent_id;
          const prev = this.thinking.get(id) ?? "";
          if (!prevThinkNonEmpty.has(id)) prevThinkNonEmpty.set(id, prev.length > 0);
          if (event.text !== "") {
            this.thinking.set(id, prev + event.text);
            dirtyThinking.add(id);
            dirtyAgents.add(id);
          }
          break;
        }
        case "agent.activity": {
          const id = event.agent_id;
          const next: AgentActivity =
            event.tool_use_id === undefined
              ? { kind: event.kind, label: event.label }
              : { kind: event.kind, label: event.label, tool_use_id: event.tool_use_id };
          if (!sameActivity(this.activity.get(id), next)) {
            this.activity.set(id, next);
            dirtyActivity.add(id);
            dirtyAgents.add(id);
          }
          break;
        }
        case "tool.updated": {
          const id = event.agent_id;
          const tools = this.activeTools.get(id);
          const known = tools?.[event.tool_use_id];
          if (!tools || !known) break;
          const merged: ActiveTool = { ...known };
          if (event.status !== undefined) merged.status = event.status;
          if (event.title !== undefined) merged.title = event.title;
          if (event.locations !== undefined) merged.locations = event.locations;
          if (event.summary !== undefined) merged.summary = event.summary;
          this.activeTools.set(id, { ...tools, [event.tool_use_id]: merged });
          dirtyTools.add(id);
          dirtyAgents.add(id);
          break;
        }
        case "side.delta": {
          const cur = this.sidePending?.side_id === event.side_id ? this.sidePending : null;
          this.sidePending = cur ? { ...cur, text: cur.text + event.text } : { side_id: event.side_id, text: event.text };
          dirtySide = true;
          break;
        }
        case "side.thinking": {
          const cur = this.sidePending?.side_id === event.side_id ? this.sidePending : { side_id: event.side_id, text: "" };
          this.sidePending = { ...cur, thinking: (cur.thinking ?? "") + event.text };
          dirtySide = true;
          break;
        }
        case "side.activity": {
          const cur = this.sidePending?.side_id === event.side_id ? this.sidePending : { side_id: event.side_id, text: "" };
          const act: { kind: string; label: string; tool_use_id?: string } = { kind: event.kind, label: event.label };
          if (event.tool_use_id !== undefined) act.tool_use_id = event.tool_use_id;
          this.sidePending = { ...cur, activity: act };
          dirtySide = true;
          break;
        }
        default:
          break;
      }
    }

    if (dirtyAgents.size === 0 && !dirtySide) return;

    for (const id of dirtyAgents) {
      this.agentTick.set(id, (this.agentTick.get(id) ?? 0) + 1);
    }
    for (const id of dirtyStreaming) {
      notifyKey(this.streamingSubs, id);
      const was = prevStreamNonEmpty.get(id) ?? false;
      const now = this.hasStreaming(id);
      if (was !== now) notifyKey(this.hasStreamingSubs, id);
    }
    for (const id of dirtyThinking) {
      notifyKey(this.thinkingSubs, id);
      const was = prevThinkNonEmpty.get(id) ?? false;
      const now = this.hasThinking(id);
      if (was !== now) notifyKey(this.hasThinkingSubs, id);
    }
    for (const id of dirtyActivity) notifyKey(this.activitySubs, id);
    for (const id of dirtyTools) notifyKey(this.activeToolsSubs, id);
    for (const id of dirtyAgents) notifyKey(this.agentSubs, id);
    if (dirtySide) notifySet(this.sidePendingSubs);
    notifySet(this.anySubs);
  }

  syncEvent(event: BridgeEvent): void {
    switch (event.type) {
      case "agent.created":
      case "agent.updated": {
        const a = event.agent;
        this.agentMeta.set(a.id, { parent_id: a.parent_id, session_id: a.session_id ?? null, status: a.status });
        break;
      }
      case "session.created": {
        if (event.session.root_agent_id) this.sessionRoots.set(event.session.id, event.session.root_agent_id);
        break;
      }
      case "session.updated": {
        if (event.deleted && event.session_id !== undefined) {
          const gone = event.session_id;
          const rootId = this.sessionRoots.get(gone);
          const evicted = new Set<string>();
          for (const id of this.trackedAgentIds()) {
            if (this.resolveAgentSession(id) === gone || (rootId !== undefined && rootId !== "" && id === rootId)) {
              evicted.add(id);
            }
          }
          for (const id of this.agentMeta.keys()) {
            if (this.resolveAgentSession(id) === gone || (rootId !== undefined && rootId !== "" && id === rootId)) {
              evicted.add(id);
            }
          }
          this.clearAgents(evicted);
          for (const id of evicted) this.agentMeta.delete(id);
          this.sessionRoots.delete(gone);
        } else if (event.session?.root_agent_id) {
          this.sessionRoots.set(event.session.id, event.session.root_agent_id);
        }
        break;
      }
      case "message.created": {
        if (event.message.role === "assistant") {
          this.clearAgentStreaming(event.message.agent_id);
        }
        break;
      }
      case "tool.started": {
        const id = event.agent_id;
        const cur = this.activeTools.get(id);
        const tool = event.started_at ? { name: event.name, started_at: event.started_at } : { name: event.name };
        this.activeTools.set(id, cur ? { ...cur, [event.tool_use_id]: tool } : { [event.tool_use_id]: tool });
        this.agentTick.set(id, (this.agentTick.get(id) ?? 0) + 1);
        notifyKey(this.activeToolsSubs, id);
        notifyKey(this.agentSubs, id);
        notifySet(this.anySubs);
        break;
      }
      case "tool.finished": {
        const id = event.agent_id;
        const cur = this.activeTools.get(id);
        if (!cur || !(event.tool_use_id in cur)) break;
        const { [event.tool_use_id]: _removed, ...rest } = cur;
        if (isEmptyRecord(rest)) this.activeTools.delete(id);
        else this.activeTools.set(id, rest);
        this.agentTick.set(id, (this.agentTick.get(id) ?? 0) + 1);
        notifyKey(this.activeToolsSubs, id);
        notifyKey(this.agentSubs, id);
        notifySet(this.anySubs);
        break;
      }
      case "turn.finished": {
        const sid = event.session_id ?? null;
        if (sid === null) {
          this.clearAgents(this.trackedAgentIds());
          break;
        }
        const root = event.agent_id ?? this.sessionRoots.get(sid);
        if (event.agent_id) this.sessionRoots.set(sid, event.agent_id);
        const targets = new Set<string>();
        for (const id of this.trackedAgentIds()) {
          if (this.resolveAgentSession(id) === sid || id === root) targets.add(id);
        }
        this.clearAgents(targets);
        break;
      }
      case "side.done":
      case "side.error": {
        this.clearSidePending(event.side_id);
        break;
      }
      default:
        break;
    }
  }

  syncAgents(agents: readonly Agent[]): void {
    for (const a of agents) {
      this.agentMeta.set(a.id, { parent_id: a.parent_id, session_id: a.session_id ?? null, status: a.status });
    }
  }

  syncSessions(sessions: readonly ProjectSession[]): void {
    for (const s of sessions) {
      if (s.kind === "main" && s.root_agent_id) this.sessionRoots.set(s.id, s.root_agent_id);
    }
  }

  settle(runningIds?: ReadonlySet<string>): void {
    const stale = new Set<string>();
    for (const id of this.trackedAgentIds()) {
      const meta = this.agentMeta.get(id);
      const isRunning = meta !== undefined ? meta.status === "running" : (runningIds?.has(id) ?? false);
      if (!isRunning) stale.add(id);
    }
    this.clearAgents(stale);
  }

  clearStreaming(agentId: string): void {
    this.clearAgentStreaming(agentId);
  }

  onRewound(root?: string): void {
    if (root === undefined) {
      this.clearAgents(this.trackedAgentIds());
      return;
    }
    const targets = new Set<string>();
    for (const id of this.trackedAgentIds()) {
      if (this.inSubtree(id, root)) targets.add(id);
    }
    this.clearAgents(targets);
  }

  onSideAsked(sideId: string): void {
    this.sidePending = { side_id: sideId, text: "" };
    notifySet(this.sidePendingSubs);
    notifySet(this.anySubs);
  }

  clearSidePending(sideId?: string): void {
    if (this.sidePending === null) return;
    if (sideId !== undefined && this.sidePending.side_id !== sideId) return;
    this.sidePending = null;
    notifySet(this.sidePendingSubs);
    notifySet(this.anySubs);
  }

  hasLiveData(): boolean {
    return this.streaming.size > 0 || this.thinking.size > 0 || this.activity.size > 0 || this.activeTools.size > 0 || this.sidePending !== null;
  }

  mergeIntoState(state: ProjectState): ProjectState {
    if (
      !this.hasLiveData() &&
      isEmptyRecord(state.streaming) &&
      isEmptyRecord(state.thinking) &&
      isEmptyRecord(state.activity) &&
      state.side.pending === null
    ) {
      return state;
    }
    const streaming: Record<string, string> = {};
    for (const [id, text] of this.streaming) streaming[id] = text;
    const thinking: Record<string, string> = {};
    for (const [id, text] of this.thinking) thinking[id] = text;
    const activity: Record<string, AgentActivity> = {};
    for (const [id, act] of this.activity) activity[id] = act;
    const activeTools: Record<string, Record<string, ActiveTool>> = {};
    for (const [id, tools] of this.activeTools) activeTools[id] = { ...tools };
    return {
      ...state,
      streaming,
      thinking,
      activity,
      activeTools,
      side: state.side.pending === this.sidePending ? state.side : { ...state.side, pending: this.sidePending },
    };
  }

  /* ---------- Internals ---------- */

  private trackedAgentIds(): Set<string> {
    const ids = new Set<string>();
    for (const id of this.streaming.keys()) ids.add(id);
    for (const id of this.thinking.keys()) ids.add(id);
    for (const id of this.activity.keys()) ids.add(id);
    for (const id of this.activeTools.keys()) ids.add(id);
    return ids;
  }

  private resolveAgentSession(agentId: string): string | null {
    const seen = new Set<string>();
    let id: string | null = agentId;
    while (id !== null && !seen.has(id)) {
      seen.add(id);
      const a = this.agentMeta.get(id);
      if (!a) break;
      if (a.session_id) return a.session_id;
      id = a.parent_id;
    }
    for (const [sid, root] of this.sessionRoots) {
      if (root === agentId) return sid;
    }
    return null;
  }

  private inSubtree(agentId: string, root: string): boolean {
    if (agentId === root) return true;
    const seen = new Set<string>();
    let id: string | null = agentId;
    while (id !== null && !seen.has(id)) {
      seen.add(id);
      if (id === root) return true;
      const a = this.agentMeta.get(id);
      if (!a) break;
      id = a.parent_id;
    }
    return false;
  }

  private clearAgentStreaming(agentId: string): void {
    const had = this.streaming.get(agentId);
    if (had === undefined) return;
    const wasNonEmpty = had.length > 0;
    this.streaming.delete(agentId);
    this.agentTick.set(agentId, (this.agentTick.get(agentId) ?? 0) + 1);
    notifyKey(this.streamingSubs, agentId);
    if (wasNonEmpty) notifyKey(this.hasStreamingSubs, agentId);
    notifyKey(this.agentSubs, agentId);
    notifySet(this.anySubs);
  }

  private clearAgents(ids: Iterable<string>): void {
    let anyCleared = false;
    for (const id of ids) {
      let agentCleared = false;
      const prevStream = this.streaming.get(id);
      if (prevStream !== undefined) {
        this.streaming.delete(id);
        notifyKey(this.streamingSubs, id);
        if (prevStream.length > 0) notifyKey(this.hasStreamingSubs, id);
        agentCleared = true;
      }
      const prevThink = this.thinking.get(id);
      if (prevThink !== undefined) {
        this.thinking.delete(id);
        notifyKey(this.thinkingSubs, id);
        if (prevThink.length > 0) notifyKey(this.hasThinkingSubs, id);
        agentCleared = true;
      }
      if (this.activity.delete(id)) {
        notifyKey(this.activitySubs, id);
        agentCleared = true;
      }
      if (this.activeTools.delete(id)) {
        notifyKey(this.activeToolsSubs, id);
        agentCleared = true;
      }
      if (agentCleared) {
        this.agentTick.set(id, (this.agentTick.get(id) ?? 0) + 1);
        notifyKey(this.agentSubs, id);
        anyCleared = true;
      }
    }
    if (anyCleared) notifySet(this.anySubs);
  }
}

export function createStreamStore(initial?: StreamStoreInitial): StreamStore {
  return new StreamStore(initial);
}

const EMPTY_STREAM_STORE = new StreamStore();
const StreamStoreContext = createContext<StreamStore>(EMPTY_STREAM_STORE);

export const StreamStoreProvider = StreamStoreContext.Provider;

/** Returns the active project's {@link StreamStore} (or a silent empty store when rendered standalone outside `ProjectProvider`). */
export function useStreamStore(): StreamStore {
  return useContext(StreamStoreContext);
}

export function useAgentStreaming(agentId: string): string {
  const store = useStreamStore();
  const subscribe = useCallback((listener: Listener) => store.subscribeStreaming(agentId, listener), [store, agentId]);
  const getSnapshot = useCallback(() => store.getStreaming(agentId), [store, agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribes only to empty <-> non-empty transitions for `agentId`'s streamed text (never fires on every token). */
export function useAgentHasStreaming(agentId: string): boolean {
  const store = useStreamStore();
  const subscribe = useCallback((listener: Listener) => store.subscribeHasStreaming(agentId, listener), [store, agentId]);
  const getSnapshot = useCallback(() => store.hasStreaming(agentId), [store, agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAgentThinking(agentId: string): string {
  const store = useStreamStore();
  const subscribe = useCallback((listener: Listener) => store.subscribeThinking(agentId, listener), [store, agentId]);
  const getSnapshot = useCallback(() => store.getThinking(agentId), [store, agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribes only to empty <-> non-empty transitions for `agentId`'s streamed thinking. */
export function useAgentHasThinking(agentId: string): boolean {
  const store = useStreamStore();
  const subscribe = useCallback((listener: Listener) => store.subscribeHasThinking(agentId, listener), [store, agentId]);
  const getSnapshot = useCallback(() => store.hasThinking(agentId), [store, agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAgentActivity(agentId: string): AgentActivity | undefined {
  const store = useStreamStore();
  const subscribe = useCallback((listener: Listener) => store.subscribeActivity(agentId, listener), [store, agentId]);
  const getSnapshot = useCallback(() => store.getActivity(agentId), [store, agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAgentActiveTools(agentId: string): Readonly<Record<string, ActiveTool>> | undefined {
  const store = useStreamStore();
  const subscribe = useCallback((listener: Listener) => store.subscribeActiveTools(agentId, listener), [store, agentId]);
  const getSnapshot = useCallback(() => store.getActiveTools(agentId), [store, agentId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSidePending(): SidePending {
  const store = useStreamStore();
  return useSyncExternalStore(store.subscribeSidePending, store.getSidePending, store.getSidePending);
}

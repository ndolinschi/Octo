import type { AccessMode, ModeEnforcement, ProjectMode, SessionModeInfo, SessionModesResponse, TierPolicy } from "@octo/agent-client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { withComments } from "../../lib/comments";
import {
  canonicalSessionMode,
  DEFAULT_SESSION_MODES,
  effectiveMode,
  findSessionMode,
  modeToSend,
  nextMode,
  nextSafeSessionMode,
  resolveAvailableModes,
  type FetchedSessionModes,
} from "../../lib/modes";
import { promptText } from "../../lib/transcript";
import { modelsPatchForSessionChoice, servedModel } from "../../lib/models";
import { canMoveToWorktree, isDefaultSession, sessionWorkspaceLabel } from "../../lib/sessions/current";
import { useApp } from "../../state/app";
import { updateBotFromTab, useBotTabBySession } from "../../state/botTabs";
import { useOptionalComments } from "../../state/comments";
import { subscribePluginBusEvents } from "../../state/pluginRuntimeBus";
import { useProject } from "../../state/project";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import type { ComposerMode, ComposerProps } from "./Composer";
import { appendToDraft, applyCrossProjectDraft, draftOf } from "./composerDraft";
import { registerChatInsert, registerChatSubmit } from "../../state/chatInsert";
import { useLatest } from "../../lib/hooks";
import type { QueuedMessage } from "./ComposerPills";
import { slot, type TabMemory } from "../../state/workspace/tabMemory";
import type { TabId } from "../../state/workspace/layout";
import { useSessionScope } from "../../state/session";
import { useHost } from "../../state/host";
import { deviceMay } from "../../lib/remoteDevice";
import { getStagedDesignNotes, setStagedDesignNotes, useStagedDesignNotesCount } from "../../state/designNotes";

/** Composers sharing a draft key (the Chat tab's and the floating one) hear each other's edits. */
type Listener = () => void;
const isQueue = (v: unknown): v is QueuedMessage[] =>
  Array.isArray(v) &&
  v.every((q: unknown) => typeof q === "object" && q !== null && "id" in q && "text" in q && typeof (q as { text: unknown }).text === "string");
const QUEUE = slot("queue", isQueue);
const QUEUE_LISTENERS = slot("queue:listeners", (v): v is Set<Listener> => v instanceof Set);
const EMPTY: QueuedMessage[] = [];

function queueListeners(memory: TabMemory, tab: TabId): Set<Listener> {
  const existing = memory.get(tab, QUEUE_LISTENERS);
  if (existing) return existing;
  const set = new Set<Listener>();
  memory.set(tab, QUEUE_LISTENERS, set);
  return set;
}

let queueId = 0;

/**
 * Messages written while a turn runs (decision 62's Queue), kept in the tab memory so both composers on the key show
 * the same queue, and sent one at a time when a turn completes. A failed or stopped turn holds the queue (the pills
 * stay; removing one is the way out) so nothing runs after a failure unasked.
 */
function useQueue(memory: TabMemory | undefined, tab: TabId) {
  const subscribe = useCallback(
    (cb: Listener) => {
      if (!memory) return () => undefined;
      const set = queueListeners(memory, tab);
      set.add(cb);
      return () => void set.delete(cb);
    },
    [memory, tab],
  );
  const items = useSyncExternalStore(subscribe, () => memory?.get(tab, QUEUE) ?? EMPTY);
  const write = useCallback(
    (next: QueuedMessage[]) => {
      if (!memory) return;
      memory.set(tab, QUEUE, next);
      queueListeners(memory, tab).forEach((l) => l());
    },
    [memory, tab],
  );
  const take = useCallback((): QueuedMessage | null => {
    const [first, ...rest] = memory?.get(tab, QUEUE) ?? EMPTY;
    if (!first) return null;
    write(rest);
    return first;
  }, [memory, tab, write]);
  const add = useCallback((text: string) => write([...(memory?.get(tab, QUEUE) ?? EMPTY), { id: `q${(queueId += 1)}`, text }]), [memory, tab, write]);
  const remove = useCallback((id: string) => write((memory?.get(tab, QUEUE) ?? EMPTY).filter((q) => q.id !== id)), [memory, tab, write]);
  return { items, take, add, remove };
}

/**
 * Everything a composer that talks to the orchestrator needs (the Chat tab's and the floating one over files): send
 * with pending code comments, stop, queue, offline reason, the draft kept in the tab memory under `tab`, the model
 * (optimistic, rolled back on failure), the router's tier policy, unified session modes and the context meter.
 */
export function useOrchestratorComposer(tab: TabId): Omit<ComposerProps, "comments"> & { commentCount: number; designNoteCount: number } {
  const { health, config, bridge } = useApp();
  const device = useHost().remoteDevice;
  const { projectId, project, state, running, send, cancel, live, update, loadFailures, applySession } = useProject();
  const isBotsHost = projectId === "__bots__";
  const ws = useOptionalWorkspace();
  const rawComments = useOptionalComments();
  const comments = isBotsHost ? null : rawComments;
  const designNoteCount = useStagedDesignNotesCount(projectId);
  const memory = ws?.memory;
  // Decision 96: a session's draft and local queue are its own, wherever its composer is (its tab, Chat, the floating one).
  const scope = useSessionScope();
  const key = scope?.memoryKey ?? tab;
  const activeSessionId = scope?.sessionId ?? ws?.chatSessionId ?? state.sessions.defaultId ?? null;
  const activeSession = scope?.session ?? (activeSessionId ? state.sessions.list.find((s) => s.id === activeSessionId) : undefined);
  const botEntry = useBotTabBySession(isBotsHost ? activeSessionId : null);
  const [pending, setPending] = useState<string | null>(null);
  const [pendingTier, setPendingTier] = useState<TierPolicy | null>(null);
  const [pendingAccess, setPendingAccess] = useState<AccessMode | null>(null);
  const [pendingMode, setPendingMode] = useState<string | null>(null);
  const [sessionModes, setSessionModes] = useState<{
    scopeKey: string;
    res: SessionModesResponse;
    sessionModesRef: readonly SessionModeInfo[] | undefined;
  } | null>(null);
  const [modesTick, setModesTick] = useState(0);
  // Parity B3 legacy fallback: the mode chosen for the next message only when talking to an older harness without session modes.
  const [override, setOverride] = useState<ProjectMode | null>(null);
  const sessionBacked = Boolean(!isBotsHost && bridge.getModes && bridge.setMode);
  const modeScopeKey = `${projectId}:${activeSessionId ?? ""}`;
  const activeSessionModesRef = useLatest(activeSession?.available_modes);
  const legacyModeValue = effectiveMode(override, project?.mode);
  const orchestratorId = project?.orchestrator_agent_id;
  const orchestrator = orchestratorId ? state.agents[orchestratorId] : undefined;
  const messages = orchestratorId ? state.messages[orchestratorId] : undefined;
  const loadFailed = loadFailures[""] !== undefined || (orchestratorId !== undefined && messages === undefined && loadFailures[orchestratorId] !== undefined);
  const current = pending ?? (botEntry?.model || project?.models.orchestrator) ?? null;
  const queue = useQueue(memory, key);
  const draft = useMemo(() => (memory ? draftOf(memory, key) : undefined), [memory, key]);
  useEffect(() => applyCrossProjectDraft(draft, projectId, activeSessionId), [draft, projectId, activeSessionId]);
  // Refresh per-session available modes when session, orchestrator model, or installed plugins/mods change.
  const orchestratorModel = project?.models.orchestrator;
  useEffect(() => {
    if (!sessionBacked || !bridge.getModes || health !== "online") return;
    let alive = true;
    void bridge
      .getModes(projectId)
      .then((res) => {
        if (alive) setSessionModes({ scopeKey: modeScopeKey, res, sessionModesRef: activeSessionModesRef.current });
      })
      .catch(() => {
        // Fall back to session record / DEFAULT_SESSION_MODES on older harnesses.
      });
    return () => {
      alive = false;
    };
  }, [sessionBacked, bridge, projectId, activeSessionId, modeScopeKey, orchestratorModel, health, modesTick, activeSessionModesRef]);
  useEffect(() => {
    if (!sessionBacked) return;
    return subscribePluginBusEvents((env) => {
      if (env.type === "modes.updated" || env.type === "plugin.activated" || env.type === "plugin.deactivated" || env.type === "plugin.uninstalled") {
        setModesTick((n) => n + 1);
      }
    });
  }, [sessionBacked]);
  // G4: "Add to chat" (editor, file tree) appends a file mention to this draft and brings the composer up.
  const focusChat = ws?.focusChat;
  const embeddedBot = isBotsHost && tab.startsWith("bot:");
  useEffect(() => {
    if (!draft || !focusChat || embeddedBot) return;
    return registerChatInsert((mention) => {
      appendToDraft(draft, mention);
      focusChat();
    });
  }, [draft, focusChat, embeddedBot]);
  const recentRequests = useMemo(() => {
    const out: string[] = [];
    for (const m of messages ?? []) {
      if (m.role !== "user" || !m.content.some((b) => b.type === "text")) continue;
      const t = promptText(m).trim();
      if (t && out[out.length - 1] !== t) out.push(t);
    }
    return out;
  }, [messages]);

  const onSend = useCallback(
    async (text: string, extra?: { attachments?: string[] }) => {
      // Pending code comments and staged Browser Design Mode annotations ride along as fenced wire blocks, then clear.
      const prepared = comments ? await comments.prepare() : null;
      const stagedNotes = projectId ? getStagedDesignNotes(projectId) : [];
      const upload = bridge.uploadAttachment;
      const preparedDesign = stagedNotes.length
        ? await import("../../lib/browser/designNotes").then((m) =>
            m.prepareDesignNotes(stagedNotes, upload ? (data, o) => upload(projectId, data, o) : undefined),
          )
        : null;
      const withCode = prepared ? withComments(text, prepared.block) : text;
      const body = preparedDesign ? (withCode.trim() ? `${withCode.trim()}\n\n${preparedDesign.block}` : preparedDesign.block) : withCode;
      const attachments = [...(extra?.attachments ?? []), ...(preparedDesign?.attachments ?? [])];
      const mode = sessionBacked ? null : modeToSend(override, project?.mode);
      const opts = { ...(mode ? { mode } : {}), ...(attachments.length ? { attachments } : {}) };
      await send(body, Object.keys(opts).length ? opts : undefined);
      prepared?.commit();
      if (preparedDesign) {
        setStagedDesignNotes(
          projectId,
          getStagedDesignNotes(projectId).filter((n) => !preparedDesign.sentIds.has(n.id)),
        );
      }
      if (!sessionBacked) setOverride(null);
    },
    [comments, bridge.uploadAttachment, projectId, send, override, project?.mode, sessionBacked],
  );
  const currentScopedModes = sessionModes?.scopeKey === modeScopeKey ? sessionModes : null;
  const availableModes: readonly SessionModeInfo[] = useMemo(() => {
    const fetched: FetchedSessionModes | null = currentScopedModes
      ? { scopeKey: currentScopedModes.scopeKey, modes: currentScopedModes.res.modes, sessionModesRef: currentScopedModes.sessionModesRef }
      : null;
    return resolveAvailableModes(fetched, modeScopeKey, activeSession?.available_modes);
  }, [currentScopedModes, modeScopeKey, activeSession?.available_modes]);

  const sessionModeValue = useMemo(
    () => canonicalSessionMode(pendingMode ?? (activeSession?.mode || currentScopedModes?.res.current_mode || project?.mode)),
    [pendingMode, activeSession?.mode, currentScopedModes?.res.current_mode, project?.mode],
  );

  const sessionEnforcement: ModeEnforcement = useMemo(() => {
    const matched = findSessionMode(availableModes, sessionModeValue);
    return activeSession?.mode_enforcement ?? matched?.enforcement ?? currentScopedModes?.res.enforcement ?? "octo";
  }, [activeSession?.mode_enforcement, availableModes, sessionModeValue, currentScopedModes?.res.enforcement]);

  const setSessionModeValue = useCallback(
    async (next: string, opts?: { confirmed?: boolean }) => {
      if (!bridge.setMode) return;
      setPendingMode(next);
      try {
        const res = await bridge.setMode(projectId, { mode: next, ...(opts?.confirmed ? { confirmed: true } : {}) });
        setSessionModes((prev) => {
          const prevModes = prev?.scopeKey === modeScopeKey ? prev.res.modes : [...availableModes];
          const nextModes = res.session?.available_modes ?? prevModes;
          return {
            scopeKey: modeScopeKey,
            res: {
              current_mode: res.current_mode,
              enforcement: res.enforcement,
              modes: nextModes,
            },
            sessionModesRef: res.session?.available_modes ?? activeSessionModesRef.current,
          };
        });
        if (res.session) applySession({ kind: "upsert", session: res.session });
      } finally {
        setPendingMode(null);
      }
    },
    [bridge, projectId, modeScopeKey, availableModes, applySession, activeSessionModesRef],
  );

  const modeApi = useMemo<ComposerMode | null>(() => {
    if (sessionBacked) {
      return {
        value: sessionModeValue,
        enforcement: sessionEnforcement,
        modes: availableModes,
        sessionBacked: true,
        isDefault: sessionModeValue === "default",
        busy: pendingMode !== null,
        choose: setSessionModeValue,
        cycle: () => {
          const next = nextSafeSessionMode(sessionModeValue, availableModes);
          if (next !== sessionModeValue) void setSessionModeValue(next).catch(() => undefined);
        },
      };
    }
    // Without plan approval the harness predates modes: no chip.
    if (!bridge.approvePlan) return null;
    const projectDefault = project?.mode ?? "agent";
    return {
      value: legacyModeValue,
      enforcement: "octo",
      modes: DEFAULT_SESSION_MODES,
      sessionBacked: false,
      isDefault: legacyModeValue === projectDefault,
      choose: (m) => setOverride(m as ProjectMode),
      cycle: () => setOverride((cur) => nextMode(effectiveMode(cur, project?.mode))),
      makeDefault: async () => {
        await update({ mode: legacyModeValue });
        setOverride(null);
      },
    };
  }, [
    sessionBacked,
    sessionModeValue,
    sessionEnforcement,
    availableModes,
    pendingMode,
    setSessionModeValue,
    bridge.approvePlan,
    legacyModeValue,
    project?.mode,
    update,
  ]);

  // The next queued message goes out once per completed turn (not after a failure or a stop); a send that fails puts it
  // back, where its pill shows it is still waiting.
  const lastTurn = state.lastTurn;
  const flushed = useRef<object | null>(null);
  const { take, add, items: queued } = queue;
  useEffect(() => {
    if (running || live !== "live" || lastTurn?.status !== "completed" || flushed.current === lastTurn || !queued.length) return;
    flushed.current = lastTurn;
    const next = take();
    if (next) onSend(next.text).catch(() => add(next.text));
  }, [running, live, lastTurn, queued.length, take, add, onSend]);

  const policy: TierPolicy = pendingTier ?? project?.models.tier_policy ?? "auto";
  const served =
    current && orchestrator?.served_model ? servedModel({ model: current, served_model: orchestrator.served_model }, config?.acp_orchestrators ?? []) : null;
  // No API key and no router: the built-in loop cannot run, so a Messages API model would fail (ACP agents still work).
  const loop = config?.builtin_loop;
  const acp = (current ?? "").startsWith("acp:");
  const noKey = loop?.available === false && !acp;
  // Plain values for the memoised result below (the objects they come from are new on every project event).
  const loopReason = loop?.reason;
  const servedTitle = served?.asked ? `${served.name} (asked for ${served.asked})` : undefined;
  const commentCount = comments?.comments.length ?? 0;
  const contextUsed = orchestrator?.context_used;
  const contextSize = orchestrator?.context_size;
  const serverQueue = bridge.sendOrQueueMessage !== undefined;
  const routed = !!config?.router;
  const { add: queueAdd, remove: queueRemove, items: queuedItems } = queue;
  // Mod+I inline agent edit sends directly (or queues if busy without serverQueue) and reveals the conversation.
  const submitInline = useLatest((prompt: string) => {
    if (running && !serverQueue) queueAdd(prompt);
    else void onSend(prompt).catch(() => undefined);
    focusChat?.();
  });
  useEffect(() => (focusChat && !embeddedBot ? registerChatSubmit((p) => submitInline.current(p)) : undefined), [focusChat, submitInline, embeddedBot]);
  const sessionProp = useMemo<ComposerProps["session"]>(() => {
    if (!activeSession || !ws || isBotsHost) return undefined;
    const title = activeSession.title.trim() || "New session";
    const isDef = isDefaultSession(activeSession);
    return {
      title,
      isDefault: isDef,
      branch: sessionWorkspaceLabel(activeSession),
      ...(ws.toolEnabled("sessions") ? { onShowAll: () => ws.openTool("sessions") } : {}),
      ...(bridge.moveSessionToWorktree && canMoveToWorktree(activeSession)
        ? {
            worktree: {
              projectId,
              session: activeSession,
              onMoved: (res) => applySession({ kind: "upsert", session: res.session }),
            },
          }
        : {}),
    };
  }, [activeSession, ws, bridge, projectId, isBotsHost, applySession]);
  // One object while nothing it holds changes: the composer is memoised, and the conversation re-renders on every scroll past a
  // turn (the pinned prompt, the rail) and every project event, which re-rendered the whole composer with it.
  return useMemo(
    () => ({
      running,
      // P2-3: the conversation stays on screen while the service is away; the composer says why it is off.
      // Remote access: a device that may not send (read-only, or sends not allowed); the composer says where that changes.
      disabledReason: !deviceMay(device, "send")
        ? device?.readOnly
          ? "Read-only"
          : "Sending is off"
        : health === "offline"
          ? // B3: the banner says what is wrong and what to do; the field only says why it is off.
            "Offline"
          : loadFailed
            ? // B3: the service answers but the session did not load ("Couldn't load the session · Retry" above): not "Reconnecting…".
              "Waiting for the session to load…"
            : live === "reconnecting"
              ? "Reconnecting…"
              : null,
      folders: isBotsHost ? [] : (project?.folders ?? []),
      notice: noKey
        ? {
            text: "No API key yet. Pick a coding agent in the model chip, or add a key in Settings.",
            ...(loopReason ? { title: loopReason } : {}),
          }
        : null,
      // Decision 49: a chosen folder joins the project (kept if it is already there).
      onAddFolder:
        project && !isBotsHost
          ? (path: string) => {
              if (project.folders.some((f) => f.path === path)) return;
              // A failed update leaves the project's folders as they were: the chip keeps showing the unchanged list.
              void update({ folders: [...project.folders.map((f) => ({ path: f.path, label: f.label })), { path }] }).catch(() => undefined);
            }
          : undefined,
      commentCount,
      designNoteCount,
      recentRequests,
      context: { used: contextUsed, size: contextSize },
      serverQueue,
      queue: { items: queuedItems, add: queueAdd, remove: queueRemove },
      model: current
        ? {
            value: current,
            title: servedTitle,
            unavailable: !botEntry && project?.models_unavailable?.some((i) => i.field === "orchestrator") === true,
            choose: async (model, force) => {
              if (!botEntry && !project) return;
              if (model === (botEntry?.model || project?.models.orchestrator)) return;
              setPending(model);
              try {
                if (botEntry) await updateBotFromTab(botEntry.id, { model });
                else if (project) await update({ models: modelsPatchForSessionChoice(model, project.models), ...(force ? { force_unverified: true } : {}) });
              } finally {
                setPending(null);
              }
            },
          }
        : null,
      tier:
        // Routing applies to Messages API models behind the router, not to an orchestrator that runs as an ACP agent.
        routed && !acp
          ? {
              value: policy,
              choose: async (next) => {
                setPendingTier(next);
                try {
                  await update({ models: { tier_policy: next } });
                } finally {
                  setPendingTier(null);
                }
              },
            }
          : null,
      mode: modeApi,
      access:
        project && !sessionBacked
          ? {
              value: pendingAccess ?? botEntry?.accessMode ?? project.access ?? "supervised",
              choose: async (next) => {
                const cur = botEntry?.accessMode ?? project.access ?? "supervised";
                if (next === cur) return;
                setPendingAccess(next);
                try {
                  if (botEntry) await updateBotFromTab(botEntry.id, { access_mode: next });
                  else await update({ access: next });
                } finally {
                  setPendingAccess(null);
                }
              },
            }
          : null,
      codeMode: !isBotsHost && project?.code_mode === true,
      session: sessionProp,
      onSend,
      acceptsImages: project?.accepts_images,
      onCancel: cancel,
      draft,
    }),
    [
      acp,
      botEntry,
      cancel,
      commentCount,
      current,
      designNoteCount,
      device,
      draft,
      health,
      isBotsHost,
      live,
      loadFailed,
      loopReason,
      modeApi,
      noKey,
      onSend,
      contextSize,
      contextUsed,
      pendingAccess,
      policy,
      project,
      queueAdd,
      queueRemove,
      queuedItems,
      recentRequests,
      routed,
      running,
      servedTitle,
      serverQueue,
      sessionBacked,
      sessionProp,
      update,
    ],
  );
}

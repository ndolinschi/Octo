import { emptyProjectState, hasParallelSessions, sessionBridge } from "@octo/agent-client";
import { useEffect, useState } from "react";
import { SWITCH_HOLD_MS } from "../lib/constants";
import { withDeadline } from "../lib/deadline";
import { useLatest } from "../lib/hooks";
import { transcriptSession } from "../lib/sessions/current";
import { loadPref, PREFS } from "../lib/storage";
import { useAppBridge } from "./app";
import {
  hasKeptFilesFor,
  keepLatest,
  keptWorkspaceKey,
  lastSessionCodec,
  notifyKeptFiles,
  projectSnapshots,
  resetKeptFiles,
  type ProjectKept,
  type ProjectSnapshot,
} from "./projectCache";
import { openingConversation } from "./projectOpening";
import { projectReducer } from "./projectReducer";
import { loadTurnChanges } from "./turnChanges";
import { walkFolders } from "./fileWalk";

/** The route switched to (its project is never null here). */
type Target = { projectId: string | null; agentId: string | null; sessionId: string | null };

/**
 * Decision 99: a project switched to that this window has not read yet is read here, out of sight, while the screen keeps
 * what it showed: the project, its sessions, what waits, the conversation the route opens, its queue, how its requests
 * ended and the files its turns changed. What is read stays in the project's snapshot (`projectCache`), so the workspace
 * mounted next paints it complete in one frame.
 *
 * Uses an imperative preloader against `bridge` (no throwaway `<ProjectProvider>` or duplicate SSE subscription) and writes
 * `syncedAt` so the immediate `ProjectProvider` mount skips a redundant `syncAll()`. Directory walking starts in the
 * background without blocking the project switch.
 */
export default function ProjectPreload(props: { target: Target; onLate(): void; onShow(): void }) {
  const bridge = useAppBridge();
  const [ready, setReady] = useState(false);
  const [lateAt, setLateAt] = useState<number | null>(null);
  const calls = useLatest(props);

  useEffect(() => {
    const id = ready
      ? window.setTimeout(() => calls.current.onShow(), lateAt === null ? 0 : lateAt + SWITCH_HOLD_MS - performance.now())
      : lateAt === null
        ? window.setTimeout(() => {
            setLateAt(performance.now());
            calls.current.onLate();
          }, SWITCH_HOLD_MS)
        : undefined;
    return () => window.clearTimeout(id);
  }, [ready, lateAt, calls]);

  const projectId = props.target.projectId ?? "";
  const agentTarget = props.target.agentId;
  const sessionTarget = props.target.sessionId;
  useEffect(() => {
    let alive = true;
    const snapshots = projectSnapshots(bridge);
    const existing = snapshots.get(projectId);
    const reads: ProjectKept = existing?.kept ?? { queues: new Map(), endings: new Map(), files: new Map() };
    const loaded = new Set<string>(existing?.loaded);

    void (async () => {
      try {
        const [project, agents, notes, sessions] = await withDeadline(
          Promise.all([
            bridge.getProject(projectId),
            bridge.listAgents(projectId),
            bridge.listNotes(projectId),
            bridge.listSessions ? withDeadline(bridge.listSessions(projectId, { limit: 200, archived: "all" })).catch(() => null) : null,
          ]),
        );
        if (!alive) return;

        let state = projectReducer(emptyProjectState(), { type: "agents", agents });
        state = projectReducer(state, { type: "notes", notes });
        if (sessions) state = projectReducer(state, { type: "sessions", sessions });

        const opening = openingConversation(
          state,
          project,
          { agentId: agentTarget, sessionId: sessionTarget },
          loadPref(PREFS.lastSession(projectId), lastSessionCodec),
        );
        const agentId = opening.agentId;
        const sessionId = opening.sessionId;
        const parallel = hasParallelSessions(state);
        const resumed = sessions && !parallel ? transcriptSession(sessions, sessions.find((s) => s.kind === "main" && s.current)?.id ?? null) : undefined;
        const transcriptScope = agentId === project.orchestrator_agent_id && resumed !== undefined ? { sessionId: resumed } : undefined;

        const scoped = parallel && sessionId ? sessionBridge(bridge, sessionId) : bridge;
        const queueKey = parallel ? sessionId : "";
        const endingsOf = (parallel ? sessionId : state.sessions.currentId) ?? "";
        const openingAgent = agentId ? state.agents[agentId] : undefined;
        const getSession = bridge.getSession;
        const endings = openingAgent?.parent_id === null && openingAgent.status !== "running" && getSession ? endingsOf : "";

        const openingWorkspaceId = sessionId ? state.sessions.list.find((s) => s.id === sessionId)?.workspace?.id : undefined;
        const workspaceId = openingWorkspaceId && openingWorkspaceId !== "shared" ? openingWorkspaceId : undefined;
        const wsKey = keptWorkspaceKey(workspaceId);
        const wsOpt = workspaceId ? { workspaceId } : undefined;

        // Start directory walk asynchronously so it populates `kept.files` without blocking the project switch.
        if (!hasKeptFilesFor(reads, workspaceId)) {
          const folderList = project.folders.map((f) => f.label);
          resetKeptFiles(reads, folderList.length > 0 ? wsKey : undefined);
          if (folderList.length > 0) {
            const collected = new Map<string, string[]>();
            for (const label of folderList) collected.set(label, []);
            void walkFolders(folderList, async (folder, path) => {
              if (reads.filesWorkspace !== wsKey) return null;
              const entries = await bridge.listFiles(projectId, folder, path, wsOpt).catch(() => null);
              if (reads.filesWorkspace !== wsKey) return null;
              const list = collected.get(folder);
              if (list && entries) {
                for (const e of entries) if (e.type === "file") list.push(e.path);
              }
              return entries;
            }).then(() => {
              if (reads.filesWorkspace !== wsKey) return;
              for (const [folder, paths] of collected) {
                if (paths.length > 0) reads.files.set(folder, paths);
              }
              notifyKeptFiles(reads);
            });
          }
        }

        const queuePromise = scoped.getQueue?.(projectId).then(
          (q) => void reads.queues.set(queueKey, q),
          () => undefined,
        );
        const firstEndingPromise =
          endings && getSession
            ? Promise.all([getSession(projectId, endings), import("../lib/storedEndings")]).then(
                ([detail, m]) => ({ exchanges: detail.exchanges, lookup: m.storedEndingLookup }),
                () => null,
              )
            : Promise.resolve(null);
        const changesPromise = loadTurnChanges(scoped, projectId);
        const waitsPromise = Promise.all([
          bridge.listApprovals ? withDeadline(bridge.listApprovals(projectId)).catch(() => null) : null,
          bridge.listInputs ? withDeadline(bridge.listInputs(projectId)).catch(() => null) : null,
        ]);
        const transcriptPromise = agentId
          ? withDeadline(bridge.getTranscript(projectId, agentId, transcriptScope)).then((transcript) => {
              loaded.add(agentId);
              return transcript;
            })
          : Promise.resolve(null);

        const [[approvals, inputs], transcript, firstEnding] = await Promise.all([
          waitsPromise,
          transcriptPromise,
          firstEndingPromise,
          queuePromise,
          changesPromise,
        ]);
        if (!alive) return;

        state = projectReducer(state, { type: "waits", approvals, inputs });
        if (transcript && agentId) {
          if (transcriptScope) {
            state = projectReducer(state, { type: "transcript", agentId, messages: transcript.messages, markers: transcript.compactions });
          } else {
            state = projectReducer(state, { type: "messages", agentId, messages: transcript.messages });
            if (transcript.compactions.length) {
              state = projectReducer(state, { type: "compactions", agentId, markers: transcript.compactions });
            }
          }
        }

        if (firstEnding && endings && getSession && transcript) {
          const messageSessions = [...new Set(transcript.messages.flatMap((m) => (m.session_id ? [m.session_id] : [])))].filter((id) => id && id !== endings);
          const more =
            messageSessions.length > 0
              ? await Promise.all(
                  messageSessions.map((id) =>
                    getSession(projectId, id).then(
                      (d) => d.exchanges,
                      () => [],
                    ),
                  ),
                )
              : [];
          if (!alive) return;
          reads.endings.set(endings, firstEnding.lookup(firstEnding.exchanges, ...more));
        }

        const entry: ProjectSnapshot = { project, state, loaded, kept: reads, syncedAt: Date.now() };
        keepLatest(snapshots, projectId, entry);
        setReady(true);
      } catch {
        // Initial load failed: mount ProjectWorkspace so ProjectProvider renders its error & retry UI.
        if (alive) setReady(true);
      }
    })();

    return () => {
      alive = false;
    };
  }, [bridge, projectId, agentTarget, sessionTarget]);

  return null;
}

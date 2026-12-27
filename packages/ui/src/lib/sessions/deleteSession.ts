import { BridgeError, type Bridge, type ProjectSession } from "@octo/agent-client";

export type DeleteSessionTarget = Pick<ProjectSession, "id" | "kind" | "state"> & {
  default?: boolean | undefined;
  current?: boolean | undefined;
};

export type DeleteSessionResult = {
  /** Replacement main session ID promoted (or freshly created) when deleting the default main session. */
  replacementId: string | null;
  /** Freshly created main session when the deleted session was the project's only main session. */
  createdSession: ProjectSession | null;
};

/**
 * Deletes any main or agent session cleanly:
 * 1. Stops any working/waiting child agent sessions and the session itself.
 * 2. When deleting the project's default/current main session, promotes another main session
 *    (or creates a fresh empty default session when deleting the last main session) first.
 * 3. Calls `bridge.deleteSession` and retries once if a race reports `current_session` or `session_running`.
 */
export async function deleteSessionCleanly(
  bridge: Bridge,
  projectId: string,
  target: DeleteSessionTarget,
  knownSessions?: readonly ProjectSession[],
): Promise<DeleteSessionResult> {
  const del = bridge.deleteSession;
  if (!del) throw new Error("This version of Octo's local service does not support deleting sessions.");

  const loadAll = async (): Promise<ProjectSession[]> => {
    if (bridge.listSessions) {
      const fetched = await bridge.listSessions(projectId, { archived: "all", limit: 200 }).catch(() => null);
      if (fetched) return fetched;
    }
    return knownSessions ? [...knownSessions] : [];
  };

  let all = knownSessions ? [...knownSessions] : await loadAll();

  const stopActive = async (list: readonly ProjectSession[]) => {
    if (target.kind === "main") {
      for (const child of list) {
        if (child.kind === "agent" && child.parent_session_id === target.id && (child.state === "working" || child.state === "waiting")) {
          await bridge.stopSession(projectId, child.id).catch(() => undefined);
        }
      }
    }
    const self = list.find((s) => s.id === target.id);
    const state = self?.state ?? target.state;
    if (state === "working" || state === "waiting") {
      await bridge.stopSession(projectId, target.id).catch(() => undefined);
    }
  };

  let replacementId: string | null = null;
  let createdSession: ProjectSession | null = null;
  const defaultMoved = () => replacementId !== null;

  const promoteReplacement = async () => {
    all = await loadAll();
    const mains = all.filter((s) => s.kind === "main" && s.id !== target.id);
    const nextMain = mains.find((s) => !s.archived) ?? mains[0];
    if (nextMain) {
      await bridge.setDefaultSession(projectId, nextMain.id);
      replacementId = nextMain.id;
      return;
    }
    const { session: fresh } = await bridge.createSession(projectId, {});
    createdSession = fresh;
    if (!(fresh.default ?? fresh.current)) {
      createdSession = await bridge.setDefaultSession(projectId, fresh.id);
    }
    replacementId = createdSession.id;
  };

  await stopActive(all);
  if (target.kind === "main" && (target.default ?? target.current)) {
    await promoteReplacement();
  }

  const remove = async () => {
    try {
      await del.call(bridge, projectId, target.id);
    } catch (err) {
      if (err instanceof BridgeError && err.code === "current_session" && target.kind === "main") {
        await promoteReplacement();
        await del.call(bridge, projectId, target.id);
      } else if (err instanceof BridgeError && err.code === "session_running") {
        await stopActive(await loadAll());
        await del.call(bridge, projectId, target.id);
      } else {
        throw err;
      }
    }
  };

  try {
    await remove();
  } catch (err) {
    // The session stays (a paired device's 403, for one), so it stays the default too.
    if (defaultMoved()) await bridge.setDefaultSession(projectId, target.id).catch(() => undefined);
    throw err;
  }

  return { replacementId, createdSession };
}

export type ArchiveSessionTarget = Pick<ProjectSession, "id" | "kind"> & {
  default?: boolean | undefined;
  current?: boolean | undefined;
};

export type ArchiveSessionResult = {
  /** Updated archived session returned by `bridge.patchSession`. */
  session: ProjectSession;
  /** Replacement main session ID promoted when archiving the default main session. */
  replacementId: string | null;
};

/**
 * Whether `target` can be archived: any non-default session, or a default main session
 * when at least one other non-archived main session exists to take over as default.
 */
export function canArchiveSession(target: ArchiveSessionTarget, sessions: readonly Pick<ProjectSession, "id" | "kind" | "archived">[]): boolean {
  const isDefault = target.kind === "main" && Boolean(target.default ?? target.current);
  if (!isDefault) return true;
  return sessions.some((s) => s.kind === "main" && s.id !== target.id && !s.archived);
}

/**
 * Archives a session cleanly:
 * 1. When archiving the project's default/current main session and another non-archived
 *    main session exists, promotes that replacement via `bridge.setDefaultSession` first.
 * 2. Calls `bridge.patchSession(projectId, target.id, { archived: true })`.
 * 3. Retries once if a race reports `current_session` and another non-archived main session exists.
 */
export async function archiveSessionCleanly(
  bridge: Bridge,
  projectId: string,
  target: ArchiveSessionTarget,
  knownSessions?: readonly ProjectSession[],
): Promise<ArchiveSessionResult> {
  const patch = bridge.patchSession;
  if (!patch) throw new Error("This version of Octo's local service does not support archiving sessions.");

  const loadAll = async (): Promise<ProjectSession[]> => {
    if (bridge.listSessions) {
      const fetched = await bridge.listSessions(projectId, { archived: "all", limit: 200 }).catch(() => null);
      if (fetched) return fetched;
    }
    return knownSessions ? [...knownSessions] : [];
  };

  let replacementId: string | null = null;
  const defaultMoved = () => replacementId !== null;

  const promoteReplacement = async (): Promise<boolean> => {
    const all = await loadAll();
    const nextMain = all.find((s) => s.kind === "main" && s.id !== target.id && !s.archived);
    if (!nextMain) return false;
    await bridge.setDefaultSession(projectId, nextMain.id);
    replacementId = nextMain.id;
    return true;
  };

  if (target.kind === "main" && (target.default ?? target.current)) {
    await promoteReplacement();
  }

  const archive = async (): Promise<ProjectSession> => {
    try {
      return await patch.call(bridge, projectId, target.id, { archived: true });
    } catch (err) {
      if (err instanceof BridgeError && err.code === "current_session" && target.kind === "main" && (await promoteReplacement())) {
        return patch.call(bridge, projectId, target.id, { archived: true });
      }
      throw err;
    }
  };

  let session: ProjectSession;
  try {
    session = await archive();
  } catch (err) {
    // As in the delete above: a refused archive gives the default back.
    if (defaultMoved()) await bridge.setDefaultSession(projectId, target.id).catch(() => undefined);
    throw err;
  }

  return { session, replacementId };
}

/** Whether "Undo" goes back to the archived session: only if it was on screen and the person is still where the archive put them. */
export function reopensOnUndo(wasOpen: boolean, replacementId: string | null, currentSession: string | null): boolean {
  return wasOpen && replacementId !== null && currentSession === replacementId;
}

/** The "Undo" of an archive: unarchives, then gives back the default the archive passed on to another session. */
export async function unarchiveSession(bridge: Bridge, projectId: string, sessionId: string, wasDefault: boolean): Promise<void> {
  await bridge.patchSession?.(projectId, sessionId, { archived: false });
  if (wasDefault) await bridge.setDefaultSession(projectId, sessionId);
}

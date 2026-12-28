import assert from "node:assert/strict";
import test from "node:test";
import { BridgeError, type Bridge, type ProjectSession } from "@octo/agent-client";
import { archiveSessionCleanly, canArchiveSession, deleteSessionCleanly, reopensOnUndo, unarchiveSession } from "./deleteSession";

function makeSession(overrides: Partial<ProjectSession> & { id: string }): ProjectSession {
  return {
    kind: "main",
    title: "",
    state: "idle",
    model: "",
    default: false,
    current: false,
    archived: false,
    exchanges: 0,
    children: 0,
    can_message: false,
    started_at: "2026-11-17T10:00:00Z",
    last_activity_at: "2026-11-17T10:00:00Z",
    ...overrides,
  };
}

test("deleteSessionCleanly stops running child agent and target session before deleting", async () => {
  const calls: string[] = [];
  const main = makeSession({ id: "s-main", state: "working" });
  const child = makeSession({ id: "s-agent", kind: "agent", parent_session_id: "s-main", state: "waiting" });
  const bridge = {
    listSessions: async () => [main, child],
    stopSession: async (_pid: string, sid: string) => {
      calls.push(`stop:${sid}`);
      return makeSession({ id: sid, state: "idle" });
    },
    deleteSession: async (_pid: string, sid: string) => {
      calls.push(`del:${sid}`);
    },
  } as unknown as Bridge;

  const res = await deleteSessionCleanly(bridge, "p1", main, [main, child]);
  assert.deepEqual(calls, ["stop:s-agent", "stop:s-main", "del:s-main"]);
  assert.equal(res.replacementId, null);
  assert.equal(res.createdSession, null);
});

test("deleteSessionCleanly promotes another main session when deleting the default session", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: true, current: true });
  const s2 = makeSession({ id: "s2", title: "Second" });
  const bridge = {
    listSessions: async () => [s1, s2],
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return { ...s2, default: true, current: true };
    },
    deleteSession: async (_pid: string, sid: string) => {
      calls.push(`del:${sid}`);
    },
  } as unknown as Bridge;

  const res = await deleteSessionCleanly(bridge, "p1", s1);
  assert.deepEqual(calls, ["default:s2", "del:s1"]);
  assert.equal(res.replacementId, "s2");
});

test("deleteSessionCleanly creates and promotes a fresh main session when deleting the only main session", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: true, current: true });
  const fresh = makeSession({ id: "s-fresh" });
  const bridge = {
    listSessions: async () => [s1],
    createSession: async () => {
      calls.push("create");
      return { session: fresh };
    },
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return { ...fresh, default: true, current: true };
    },
    deleteSession: async (_pid: string, sid: string) => {
      calls.push(`del:${sid}`);
    },
  } as unknown as Bridge;

  const res = await deleteSessionCleanly(bridge, "p1", s1);
  assert.deepEqual(calls, ["create", "default:s-fresh", "del:s1"]);
  assert.equal(res.replacementId, "s-fresh");
  assert.equal(res.createdSession?.id, "s-fresh");
});

test("deleteSessionCleanly retries when server responds with current_session race", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: false });
  const s2 = makeSession({ id: "s2", default: false });
  let firstAttempt = true;
  const bridge = {
    listSessions: async () => [s1, s2],
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return { ...s2, default: true, current: true };
    },
    deleteSession: async (_pid: string, sid: string) => {
      calls.push(`del:${sid}`);
      if (firstAttempt) {
        firstAttempt = false;
        throw new BridgeError(409, "current_session", "Session is current");
      }
    },
  } as unknown as Bridge;

  const res = await deleteSessionCleanly(bridge, "p1", s1);
  assert.deepEqual(calls, ["del:s1", "default:s2", "del:s1"]);
  assert.equal(res.replacementId, "s2");
});

test("canArchiveSession allows archiving default session only when another unarchived main session exists", () => {
  const def = makeSession({ id: "s1", default: true, current: true });
  const other = makeSession({ id: "s2" });
  const archived = makeSession({ id: "s3", archived: true });
  const agent = makeSession({ id: "a1", kind: "agent" });

  assert.equal(canArchiveSession(def, [def]), false);
  assert.equal(canArchiveSession(def, [def, archived, agent]), false);
  assert.equal(canArchiveSession(def, [def, other]), true);
  assert.equal(canArchiveSession(other, [def, other]), true);
  assert.equal(canArchiveSession(agent, [def, agent]), true);
});

test("archiveSessionCleanly promotes another unarchived main session before archiving default session", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: true, current: true });
  const sArchived = makeSession({ id: "s-old", archived: true });
  const s2 = makeSession({ id: "s2", title: "Second" });
  const bridge = {
    listSessions: async () => [s1, sArchived, s2],
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return { ...s2, default: true, current: true };
    },
    patchSession: async (_pid: string, sid: string, patch: { archived?: boolean }) => {
      calls.push(`patch:${sid}:${String(patch.archived)}`);
      return { ...s1, default: false, current: false, archived: true };
    },
  } as unknown as Bridge;

  const res = await archiveSessionCleanly(bridge, "p1", s1, [s1, sArchived, s2]);
  assert.deepEqual(calls, ["default:s2", "patch:s1:true"]);
  assert.equal(res.replacementId, "s2");
  assert.equal(res.session.archived, true);
});

test("archiveSessionCleanly archives non-default session without promoting", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: true, current: true });
  const s2 = makeSession({ id: "s2" });
  const bridge = {
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return s2;
    },
    patchSession: async (_pid: string, sid: string, patch: { archived?: boolean }) => {
      calls.push(`patch:${sid}:${String(patch.archived)}`);
      return { ...s2, archived: true };
    },
  } as unknown as Bridge;

  const res = await archiveSessionCleanly(bridge, "p1", s2, [s1, s2]);
  assert.deepEqual(calls, ["patch:s2:true"]);
  assert.equal(res.replacementId, null);
  assert.equal(res.session.archived, true);
});

test("archiveSessionCleanly falls back to knownSessions when listSessions is unavailable", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: true, current: true });
  const s2 = makeSession({ id: "s2" });
  const bridge = {
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return { ...s2, default: true, current: true };
    },
    patchSession: async (_pid: string, sid: string, patch: { archived?: boolean }) => {
      calls.push(`patch:${sid}:${String(patch.archived)}`);
      return { ...s1, default: false, current: false, archived: true };
    },
  } as unknown as Bridge;

  const res = await archiveSessionCleanly(bridge, "p1", s1, [s1, s2]);
  assert.deepEqual(calls, ["default:s2", "patch:s1:true"]);
  assert.equal(res.replacementId, "s2");
});

test("archiveSessionCleanly retries on current_session race and rethrows if no replacement exists", async () => {
  const calls: string[] = [];
  const s1 = makeSession({ id: "s1", default: false });
  const s2 = makeSession({ id: "s2", default: false });
  let firstAttempt = true;
  const bridge = {
    listSessions: async () => [s1, s2],
    setDefaultSession: async (_pid: string, sid: string) => {
      calls.push(`default:${sid}`);
      return { ...s2, default: true, current: true };
    },
    patchSession: async (_pid: string, sid: string, patch: { archived?: boolean }) => {
      calls.push(`patch:${sid}:${String(patch.archived)}`);
      if (firstAttempt) {
        firstAttempt = false;
        throw new BridgeError(409, "current_session", "Session is current");
      }
      return { ...s1, archived: true };
    },
  } as unknown as Bridge;

  const res = await archiveSessionCleanly(bridge, "p1", s1);
  assert.deepEqual(calls, ["patch:s1:true", "default:s2", "patch:s1:true"]);
  assert.equal(res.replacementId, "s2");

  const soloBridge = {
    listSessions: async () => [s1],
    patchSession: async () => {
      throw new BridgeError(409, "current_session", "Session is current");
    },
  } as unknown as Bridge;
  await assert.rejects(archiveSessionCleanly(soloBridge, "p1", s1), (err) => err instanceof BridgeError && err.code === "current_session");
});

test("unarchiveSession restores the default only when the archive had passed it on", async () => {
  const calls: string[] = [];
  const bridge = {
    patchSession: async (_pid: string, sid: string, patch: { archived?: boolean }) => calls.push(`patch ${sid} ${patch.archived}`),
    setDefaultSession: async (_pid: string, sid: string) => calls.push(`default ${sid}`),
  } as unknown as Bridge;
  await unarchiveSession(bridge, "p", "a", false);
  await unarchiveSession(bridge, "p", "b", true);
  assert.deepEqual(calls, ["patch a false", "patch b false", "default b"]);
});

test("Undo reopens the archived session only if it was on screen and the person has not moved", () => {
  assert.equal(reopensOnUndo(true, "next", "next"), true);
  assert.equal(reopensOnUndo(false, "next", "next"), false); // already on the replacement
  assert.equal(reopensOnUndo(true, "next", "other"), false);
  assert.equal(reopensOnUndo(true, null, null), false);
});

test("a refused archive or delete of the default session gives the default back", async () => {
  const s1 = { id: "s1", kind: "main" as const, state: "idle" as const, default: true, archived: false };
  const s2 = { id: "s2", kind: "main" as const, state: "idle" as const, default: false, archived: false };
  const defaults: string[] = [];
  const refuse = async () => {
    throw new Error("403");
  };
  const bridge = {
    listSessions: async () => [s1, s2],
    setDefaultSession: async (_pid: string, sid: string) => void defaults.push(sid),
    patchSession: refuse,
    deleteSession: refuse,
  } as unknown as Bridge;

  await assert.rejects(archiveSessionCleanly(bridge, "p1", s1), () => true);
  await assert.rejects(deleteSessionCleanly(bridge, "p1", s1), () => true);
  assert.deepEqual(defaults, ["s2", "s1", "s2", "s1"]);
});

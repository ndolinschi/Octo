import { createHttpBridge, sessionBridge, type Bridge, type BridgeEvent, type TurnChanges } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { bindTurnChangesEvents, findTurnChanges, loadTurnChanges, refreshTurnChanges, subscribeTurnChanges, turnChangesEntry } from "./turnChanges";

function makeTurn(turnId: number, sessionId: string, path = "ARCHITECTURE.md"): TurnChanges {
  return {
    turn_id: turnId,
    session_id: sessionId,
    added: 12,
    removed: 3,
    files: [
      {
        turn_id: turnId,
        folder: "app",
        path,
        kind: "modified",
        added: 12,
        removed: 3,
        created_at: "2026-12-01T00:00:00Z",
        note: "",
        source: "write_file",
        change_ids: [turnId],
        agent_ids: ["orch"],
      },
    ],
  };
}

function makeBridge(bySession: Record<string, TurnChanges[]>): { bridge: Bridge; calls: (string | undefined)[] } {
  const calls: (string | undefined)[] = [];
  const bridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: async (url) => {
      const sid = new URL(url).searchParams.get("session") ?? undefined;
      calls.push(sid);
      return { ok: true, status: 200, text: async () => JSON.stringify({ turns: bySession[sid ?? ""] ?? [] }) };
    },
  });
  return { bridge, calls };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve: (value: T) => void = () => undefined;
  let reject: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("turnChangesEntry isolates sessions on the same project and shares preload cache for the same session", async () => {
  const turnA = makeTurn(9, "ses_A");
  const { bridge, calls } = makeBridge({ ses_A: [turnA], ses_B: [] });

  const scopedA1 = sessionBridge(bridge, "ses_A");
  const scopedA2 = sessionBridge(bridge, "ses_A");
  const scopedB = sessionBridge(bridge, "ses_B");
  const rescopedB = sessionBridge(scopedA1, "ses_B");

  const entryA1 = turnChangesEntry(scopedA1, "p1");
  const entryA2 = turnChangesEntry(scopedA2, "p1");
  const entryB = turnChangesEntry(scopedB, "p1");
  const entryRescopedB = turnChangesEntry(rescopedB, "p1");

  assert.equal(entryA1, entryA2, "same session across preload and SessionScope shares one cache entry");
  assert.notEqual(entryA1, entryB, "separate worktree session gets its own cache entry");
  assert.equal(entryB, entryRescopedB, "re-scoped sessionBridge shares the target session's cache entry");

  await loadTurnChanges(scopedA1, "p1", entryA1);
  await loadTurnChanges(rescopedB, "p1", entryRescopedB);

  assert.deepEqual(entryA2.data, [turnA]);
  assert.deepEqual(entryB.data, []);
  assert.deepEqual(calls, ["ses_A", "ses_B"]);
});

test("loadTurnChanges deduplicates concurrent in-flight reads for the same session", async () => {
  const turn1 = makeTurn(1, "ses_A");
  const pending = deferred<{ ok: boolean; status: number; text: () => Promise<string> }>();
  let fetches = 0;
  const bridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: () => {
      fetches += 1;
      return pending.promise;
    },
  });
  const scoped = sessionBridge(bridge, "ses_A");
  const entry = turnChangesEntry(scoped, "p1");
  let notifications = 0;
  const unsub = subscribeTurnChanges(entry, () => {
    notifications += 1;
  });

  const reader = {};
  const p1 = loadTurnChanges(scoped, "p1", entry, reader);
  const p2 = loadTurnChanges(scoped, "p1", entry, reader);
  const p3 = loadTurnChanges(scoped, "p1", entry);

  assert.equal(p1, p2);
  assert.equal(p1, p3);

  pending.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ turns: [turn1] }) });
  await Promise.all([p1, p2, p3]);
  unsub();

  assert.equal(fetches, 1);
  assert.equal(notifications, 1);
  assert.deepEqual(entry.data, [turn1]);
});

test("refreshTurnChanges while loading coalesces into one follow-up fetch and resolves with fresh data", async () => {
  const turn1 = makeTurn(1, "ses_A", "first.ts");
  const turn2 = makeTurn(2, "ses_A", "second.ts");
  const responses = [
    deferred<{ ok: boolean; status: number; text: () => Promise<string> }>(),
    deferred<{ ok: boolean; status: number; text: () => Promise<string> }>(),
  ];
  let fetches = 0;
  const bridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: () => {
      const next = responses[fetches];
      fetches += 1;
      if (!next) throw new Error(`unexpected fetch #${fetches}`);
      return next.promise;
    },
  });
  const scoped = sessionBridge(bridge, "ses_A");
  const entry = turnChangesEntry(scoped, "p1");
  const snapshots: (TurnChanges[] | null)[] = [];
  const unsub = subscribeTurnChanges(entry, () => snapshots.push(entry.data));

  const firstLoad = loadTurnChanges(scoped, "p1", entry);
  // Two events arrive before the first fetch completes; both coalesce into a single follow-up fetch.
  const r1 = refreshTurnChanges(scoped, "p1", entry);
  const r2 = refreshTurnChanges(scoped, "p1", entry);
  assert.equal(r1, firstLoad);
  assert.equal(r2, firstLoad);

  responses[0]?.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ turns: [turn1] }) });
  // Yield so the first fetch settles and kicks off the follow-up fetch.
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(entry.data, [turn1], "first snapshot paints immediately while follow-up runs");

  responses[1]?.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ turns: [turn2, turn1] }) });
  await Promise.all([firstLoad, r1, r2]);
  unsub();

  assert.equal(fetches, 2);
  assert.deepEqual(entry.data, [turn2, turn1]);
  assert.deepEqual(snapshots, [[turn1], [turn2, turn1]]);
});

test("transient fetch failure keeps previous data, avoids retry loops, and retries on the next load", async () => {
  const turn1 = makeTurn(1, "ses_A");
  let attempt = 0;
  const bridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("offline");
      if (attempt === 2) return { ok: true, status: 200, text: async () => JSON.stringify({ turns: [turn1] }) };
      throw new Error("transient");
    },
  });
  const scoped = sessionBridge(bridge, "ses_A");
  const entry = turnChangesEntry(scoped, "p1");
  let notifications = 0;
  const unsub = subscribeTurnChanges(entry, () => {
    notifications += 1;
  });

  // Initial failure leaves data null and entry stale (no infinite loop).
  await loadTurnChanges(scoped, "p1", entry);
  assert.equal(attempt, 1);
  assert.equal(entry.data, null);
  assert.equal(entry.stale, true);
  assert.equal(notifications, 0);

  // Subsequent call retries cleanly because the entry stayed stale.
  await loadTurnChanges(scoped, "p1", entry);
  assert.equal(attempt, 2);
  assert.deepEqual(entry.data, [turn1]);
  assert.equal(entry.stale, false);
  assert.equal(notifications, 1);

  // A failed refresh preserves existing data and marks stale for a future load.
  await refreshTurnChanges(scoped, "p1", entry);
  assert.equal(attempt, 3);
  assert.deepEqual(entry.data, [turn1]);
  assert.equal(entry.stale, true);
  assert.equal(notifications, 1);
  unsub();
});

test("out-of-order responses across sessions never leak stale changes across sessions", async () => {
  const turnA = makeTurn(1, "ses_A", "a.ts");
  const turnB = makeTurn(2, "ses_B", "b.ts");
  const resA = deferred<{ ok: boolean; status: number; text: () => Promise<string> }>();
  const resB = deferred<{ ok: boolean; status: number; text: () => Promise<string> }>();
  const bridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: (url) => {
      const sid = new URL(url).searchParams.get("session");
      return sid === "ses_A" ? resA.promise : resB.promise;
    },
  });
  const scopedA = sessionBridge(bridge, "ses_A");
  const scopedB = sessionBridge(bridge, "ses_B");
  const entryA = turnChangesEntry(scopedA, "p1");
  const entryB = turnChangesEntry(scopedB, "p1");

  let notifyB = 0;
  const unsubB = subscribeTurnChanges(entryB, () => {
    notifyB += 1;
  });

  const loadA = loadTurnChanges(scopedA, "p1", entryA);
  const loadB = loadTurnChanges(scopedB, "p1", entryB);

  // Session B finishes first; slow Session A settles afterwards and must not touch Session B.
  resB.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ turns: [turnB] }) });
  await loadB;
  assert.deepEqual(entryB.data, [turnB]);
  assert.equal(notifyB, 1);

  resA.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ turns: [turnA] }) });
  await loadA;
  unsubB();

  assert.deepEqual(entryA.data, [turnA]);
  assert.deepEqual(entryB.data, [turnB]);
  assert.equal(notifyB, 1);
});

test("turnChangesEntry evicts idle session entries above the cap while retaining subscribed entries", () => {
  const { bridge } = makeBridge({});
  const pinnedScoped = sessionBridge(bridge, "ses_pinned");
  const pinned = turnChangesEntry(pinnedScoped, "p1");
  const unsub = subscribeTurnChanges(pinned, () => undefined);

  const firstIdleScoped = sessionBridge(bridge, "ses_idle_0");
  const firstIdle = turnChangesEntry(firstIdleScoped, "p1");

  // Fill beyond the per-project session cap (32) with idle entries.
  for (let i = 1; i <= 40; i++) {
    turnChangesEntry(sessionBridge(bridge, `ses_idle_${i}`), "p1");
  }

  assert.equal(turnChangesEntry(pinnedScoped, "p1"), pinned, "subscribed entry is never evicted");
  assert.notEqual(turnChangesEntry(firstIdleScoped, "p1"), firstIdle, "oldest idle entry was evicted once the cap was exceeded");
  unsub();
});

test("bindTurnChangesEvents shares one event listener and preserves unchanged turn object identity across reloads", async () => {
  let turns = [makeTurn(1, "ses_A", "a.ts"), makeTurn(2, "ses_A", "b.ts")];
  let fetches = 0;
  let listenerCount = 0;
  const listeners = new Set<(ev: BridgeEvent) => void>();
  const bridge = createHttpBridge({
    baseUrl: "http://h:1",
    fetch: async () => {
      fetches += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ turns }) };
    },
  });
  const onEvent = (l: (ev: BridgeEvent) => void) => {
    listenerCount += 1;
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  };
  const entry = turnChangesEntry(bridge, "p_shared");
  await loadTurnChanges(bridge, "p_shared", entry);
  const firstTurn1 = findTurnChanges(entry.data, 1);
  assert.ok(firstTurn1);
  const u1 = bindTurnChangesEvents(entry, bridge, "p_shared", onEvent);
  const u2 = bindTurnChangesEvents(entry, bridge, "p_shared", onEvent);
  const u3 = bindTurnChangesEvents(entry, bridge, "p_shared", onEvent);
  assert.equal(listenerCount, 1, "multiple subscribers share one change.recorded listener");

  // Reload where only turn 2 changed: turn 1 preserves exact reference identity.
  turns = [makeTurn(1, "ses_A", "a.ts"), makeTurn(2, "ses_A", "b2.ts")];
  for (const l of listeners) l({ type: "change.recorded", seq: 1, turn_id: 2, change: {} as never });
  await entry.loading;
  assert.equal(fetches, 2, "one shared fetch per change.recorded across 3 bindings");
  assert.equal(findTurnChanges(entry.data, 1), firstTurn1, "unchanged turn keeps identical reference");
  assert.notEqual(findTurnChanges(entry.data, 2)?.files[0]?.path, "b.ts");

  u1();
  u2();
  assert.equal(listeners.size, 1);
  u3();
  assert.equal(listeners.size, 0);
});

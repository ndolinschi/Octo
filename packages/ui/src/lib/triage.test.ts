import assert from "node:assert/strict";
import test from "node:test";
import { needsYouCount, sessionTriageOf, triageGroups, triageOf, workingSessions } from "./triage";

test("triageOf", () => {
  assert.equal(triageOf({ kind: "needs", error: null, at: null }, true), "needs");
  assert.equal(triageOf({ kind: "working", agents: [] }, true), "working");
  assert.equal(triageOf({ kind: "idle", at: null }, true), "review");
  assert.equal(triageOf({ kind: "idle", at: null }, false), "idle");
  assert.equal(triageOf({ kind: "new" }, false), "idle");
});

test("triageGroups sorts each group by recency", () => {
  const p = (id: string, t: string) => ({ id, updated_at: t });
  const g = triageGroups([
    { project: p("a", "2026-11-10T00:00:00Z"), triage: "idle" },
    { project: p("b", "2026-11-11T00:00:00Z"), triage: "idle" },
    { project: p("c", "2026-11-09T00:00:00Z"), triage: "needs" },
  ]);
  assert.deepEqual(
    g.idle.map((x) => x.id),
    ["b", "a"],
  );
  assert.deepEqual(
    g.needs.map((x) => x.id),
    ["c"],
  );
  assert.deepEqual(g.working, []);
});

test("decision 96: sessions triage by their own state; only a project's newest finished session is ready to review", () => {
  assert.equal(sessionTriageOf({ state: "waiting" }, false, false), "needs");
  assert.equal(sessionTriageOf({ state: "idle", needs_you: true }, false, false), "needs");
  assert.equal(sessionTriageOf({ state: "failed" }, false, false), "needs");
  assert.equal(sessionTriageOf({ state: "queued" }, false, false), "working");
  assert.equal(sessionTriageOf({ state: "working" }, true, true), "working");
  assert.equal(sessionTriageOf({ state: "idle" }, true, true), "review");
  assert.equal(sessionTriageOf({ state: "stopped" }, true, false), "idle");
  assert.equal(sessionTriageOf({ state: "idle" }, false, true), "idle");
});

test("D8: the status bar counts failed and waiting sessions, and a needing project only once", () => {
  const sessions = [
    { project_id: "a", state: "waiting" as const },
    { project_id: "a", state: "failed" as const },
    { project_id: "b", state: "idle" as const },
    { project_id: "c", state: "failed" as const, archived: true },
  ];
  const projects = [
    { id: "a", status: "running", needs_you: true },
    { id: "b", status: "idle", attention: "failed" },
    { id: "d", status: "unavailable" },
  ];
  assert.equal(needsYouCount(sessions, projects), 4);
  assert.equal(needsYouCount([], projects), 3);
});

test("the status bar's working count is Home's Working tile: sessions at work or queued, not archived ones or ones that wait", () => {
  const states = [
    { state: "working" },
    { state: "queued" },
    { state: "working", needs_you: true },
    { state: "working", archived: true },
    { state: "idle" },
  ] as const;
  assert.equal(workingSessions(states), 2);
});

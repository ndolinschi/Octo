import assert from "node:assert/strict";
import test from "node:test";
import type { Plan } from "@octo/agent-client";
import {
  dropPlansFromTurn,
  filterPlansBeforeTurn,
  getPlanTabState,
  getSessionPlansCache,
  hasPendingPlanForSession,
  planBelongsToSession,
  plansEqual,
  selectPlan,
  setPlanTabState,
  setSessionPlansCache,
  sortPlansNewestFirst,
  upsertPlan,
} from "./planTabs";

function samplePlan(over: Partial<Plan> = {}): Plan {
  return {
    id: "pln_1",
    turn_id: 10,
    text: "# Plan: Add fallback\n\n1. Inspect repo",
    status: "pending",
    created_at: "2026-11-27T00:00:00Z",
    approved_at: null,
    ...over,
  };
}

test("setPlanTabState stores and updates plans per project", () => {
  const p = samplePlan();
  setPlanTabState("proj_a", p, "Plan: Add fallback");
  assert.deepEqual(getPlanTabState("proj_a", "pln_1"), { plan: p, title: "Plan: Add fallback" });
  assert.equal(getPlanTabState("proj_b", "pln_1"), undefined);

  const approved = samplePlan({ status: "approved", approved_at: "2026-11-27T00:05:00Z" });
  setPlanTabState("proj_a", approved, "Plan: Add fallback");
  assert.equal(getPlanTabState("proj_a", "pln_1")?.plan.status, "approved");
});

test("dropPlansFromTurn removes plans at or after the rewound turn, scoped by session when provided", () => {
  setPlanTabState("proj_rw", samplePlan({ id: "pln_old", turn_id: 5, session_id: "ses_a" }), "Plan");
  setPlanTabState("proj_rw", samplePlan({ id: "pln_cut", turn_id: 10, session_id: "ses_a" }), "Plan");
  setPlanTabState("proj_rw", samplePlan({ id: "pln_other", turn_id: 12, session_id: "ses_b" }), "Plan");
  setPlanTabState("proj_rw", samplePlan({ id: "pln_later", turn_id: 14, session_id: "ses_a" }), "Plan");

  dropPlansFromTurn("proj_rw", 10, "ses_a");

  assert.ok(getPlanTabState("proj_rw", "pln_old"));
  assert.equal(getPlanTabState("proj_rw", "pln_cut"), undefined);
  assert.equal(getPlanTabState("proj_rw", "pln_later"), undefined);
  assert.ok(getPlanTabState("proj_rw", "pln_other"), "rewinding ses_a preserves ses_b plans");

  dropPlansFromTurn("proj_rw", 10);
  assert.equal(getPlanTabState("proj_rw", "pln_other"), undefined);
});

test("hasPendingPlanForSession and planBelongsToSession check plans scoped by session", () => {
  setPlanTabState("proj_ses", samplePlan({ id: "pln_s1", session_id: "ses_1", status: "pending" }), "Plan 1");
  setPlanTabState("proj_ses", samplePlan({ id: "pln_s2", session_id: "ses_2", status: "approved", approved_at: "2026-11-27T00:05:00Z" }), "Plan 2");

  assert.equal(hasPendingPlanForSession("proj_ses", "ses_1"), true);
  assert.equal(hasPendingPlanForSession("proj_ses", "ses_2"), false);
  assert.equal(hasPendingPlanForSession("proj_ses", "ses_3"), false);
  assert.equal(hasPendingPlanForSession("proj_ses", null), true);

  assert.equal(planBelongsToSession({ session_id: "ses_1" }, "ses_1"), true);
  assert.equal(planBelongsToSession({ session_id: "ses_1" }, "ses_2"), false);
  assert.equal(planBelongsToSession({}, "ses_1"), true);
  assert.equal(planBelongsToSession({ session_id: "ses_1" }, null), true);
});

test("pure plan list helpers sort newest-first, upsert without unnecessary copies, filter, and select", () => {
  const older = samplePlan({ id: "pln_1", turn_id: 1, created_at: "2026-11-27T00:00:00Z" });
  const newer = samplePlan({ id: "pln_2", turn_id: 2, created_at: "2026-11-27T00:05:00Z" });
  const sorted = sortPlansNewestFirst([older, newer]);
  assert.deepEqual(
    sorted.map((p) => p.id),
    ["pln_2", "pln_1"],
  );

  // No-op upsert keeps reference identity.
  assert.equal(upsertPlan(sorted, { ...newer }), sorted);

  // Updating status replaces in place while preserving order.
  const approved = { ...older, status: "approved" as const, approved_at: "2026-11-27T00:06:00Z" };
  const updated = upsertPlan(sorted, approved);
  assert.equal(updated[1]?.status, "approved");
  assert.equal(plansEqual(sorted, updated), false);

  // Rewind filter keeps reference identity when nothing is cut.
  assert.equal(filterPlansBeforeTurn(updated, 10), updated);
  assert.deepEqual(
    filterPlansBeforeTurn(updated, 2).map((p) => p.id),
    ["pln_1"],
  );

  // Selection prefers matching id and falls back to newest or null.
  assert.equal(selectPlan(updated, "pln_1")?.id, "pln_1");
  assert.equal(selectPlan(updated, "pln_missing")?.id, "pln_2");
  assert.equal(selectPlan([], "pln_1"), null);
});

test("session plans cache sorts, stabilizes equal refreshes, and stays in sync with live updates and rewinds", () => {
  const p1 = samplePlan({ id: "pln_c1", turn_id: 2, session_id: "ses_c", created_at: "2026-11-27T00:00:00Z" });
  const p2 = samplePlan({ id: "pln_c2", turn_id: 5, session_id: "ses_c", created_at: "2026-11-27T00:10:00Z" });

  const stored = setSessionPlansCache("proj_cache", "ses_c", [p1, p2], 1000);
  assert.deepEqual(
    stored.map((p) => p.id),
    ["pln_c2", "pln_c1"],
  );
  assert.equal(getPlanTabState("proj_cache", "pln_c2")?.title, "Plan: Add fallback");

  // Re-setting structurally identical data preserves the cached array reference.
  const refreshed = setSessionPlansCache("proj_cache", "ses_c", [{ ...p1 }, { ...p2 }], 2000);
  assert.equal(refreshed, stored);
  assert.equal(getSessionPlansCache("proj_cache", "ses_c")?.fetchedAt, 2000);

  // Live plan event updates an existing cached session list (and ignores unrelated sessions).
  const p3 = samplePlan({ id: "pln_c3", turn_id: 8, session_id: "ses_c", created_at: "2026-11-27T00:20:00Z" });
  const pOther = samplePlan({ id: "pln_other", turn_id: 9, session_id: "ses_other", created_at: "2026-11-27T00:25:00Z" });
  setPlanTabState("proj_cache", p3, "Plan 3");
  setPlanTabState("proj_cache", pOther, "Plan Other");
  assert.deepEqual(
    getSessionPlansCache("proj_cache", "ses_c")?.plans.map((p) => p.id),
    ["pln_c3", "pln_c2", "pln_c1"],
  );
  // An uncached session must not be given a partial list from a single event.
  assert.equal(getSessionPlansCache("proj_cache", "ses_other"), undefined);

  // Session-scoped rewind prunes the cached list too.
  dropPlansFromTurn("proj_cache", 5, "ses_c");
  assert.deepEqual(
    getSessionPlansCache("proj_cache", "ses_c")?.plans.map((p) => p.id),
    ["pln_c1"],
  );
});

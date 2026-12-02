import type { Plan } from "@octo/agent-client";
import { useSyncExternalStore } from "react";
import { planTitle } from "../lib/planTitle";

export type PlanTabEntry = { plan: Plan; title: string };
export type SessionPlansCache = { readonly plans: readonly Plan[]; readonly fetchedAt: number };

type SessionPlansEntry = SessionPlansCache & { readonly pid: string; readonly sessionId: string | null };

const MAX_SESSION_LIST_ENTRIES = 64;

const plans = new Map<string, PlanTabEntry>();
const sessionLists = new Map<string, SessionPlansEntry>();
const revs = new Map<string, number>();
const subs = new Map<string, Set<() => void>>();

function bump(pid: string): void {
  revs.set(pid, (revs.get(pid) ?? 0) + 1);
  subs.get(pid)?.forEach((fn) => fn());
}

function planKey(pid: string, planId: string): string {
  return `${pid}:${planId}`;
}

function sessionListKey(pid: string, sessionId: string | null): string {
  return `${pid}:${sessionId ?? ""}`;
}

function planSame(a: Plan, b: Plan): boolean {
  return (
    a.id === b.id &&
    a.turn_id === b.turn_id &&
    a.text === b.text &&
    a.status === b.status &&
    a.created_at === b.created_at &&
    a.approved_at === b.approved_at &&
    a.session_id === b.session_id
  );
}

function comparePlansNewestFirst(a: Plan, b: Plan): number {
  const ta = Date.parse(a.created_at);
  const tb = Date.parse(b.created_at);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
  if (a.created_at !== b.created_at) return b.created_at.localeCompare(a.created_at);
  if (a.turn_id !== b.turn_id) return b.turn_id - a.turn_id;
  return b.id.localeCompare(a.id);
}

/** Whether `plan` belongs to `sessionId` (or matches unconditionally when either side is unscoped). */
export function planBelongsToSession(plan: Pick<Plan, "session_id">, sessionId: string | null): boolean {
  return !sessionId || !plan.session_id || plan.session_id === sessionId;
}

/** Returns a new array of plans ordered newest-first by creation timestamp, turn id, and id. */
export function sortPlansNewestFirst(list: readonly Plan[]): Plan[] {
  return [...list].sort(comparePlansNewestFirst);
}

/** Structural equality check for two plan lists (used to avoid redundant state updates on background refresh). */
export function plansEqual(a: readonly Plan[], b: readonly Plan[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || !planSame(x, y)) return false;
  }
  return true;
}

/** Updates an existing plan in place or inserts a new one while preserving newest-first order; returns `list` unchanged when identical. */
export function upsertPlan(list: readonly Plan[], plan: Plan): readonly Plan[] {
  const idx = list.findIndex((p) => p.id === plan.id);
  if (idx >= 0) {
    const existing = list[idx];
    if (existing && planSame(existing, plan)) return list;
    const next = list.map((p, i) => (i === idx ? plan : p));
    return next.sort(comparePlansNewestFirst);
  }
  return sortPlansNewestFirst([plan, ...list]);
}

/** Drops plans created at or after `messageId`; returns `list` unchanged when nothing is removed. */
export function filterPlansBeforeTurn(list: readonly Plan[], messageId: number): readonly Plan[] {
  if (!list.some((p) => p.turn_id >= messageId)) return list;
  return list.filter((p) => p.turn_id < messageId);
}

/** Resolves the currently selected plan in `list`, falling back to the newest plan or null. */
export function selectPlan(list: readonly Plan[], selectedId: string | null): Plan | null {
  return (selectedId ? list.find((p) => p.id === selectedId) : undefined) ?? list[0] ?? null;
}

function storePlanEntry(pid: string, plan: Plan, title: string): boolean {
  const key = planKey(pid, plan.id);
  const prev = plans.get(key);
  if (prev && planSame(prev.plan, plan) && prev.title === title) return false;
  plans.set(key, { plan, title });
  return true;
}

/** Cached plan and its derived title for a project's `plan:<id>` tab (written by `PlanCard`, `PlanTab` and `PlansPane`). */
export function getPlanTabState(pid: string, planId: string): PlanTabEntry | undefined {
  return plans.get(planKey(pid, planId));
}

/** Stores or updates a plan in the tab cache, keeps any matching session list cache in sync, and notifies subscribers for `pid`. */
export function setPlanTabState(pid: string, plan: Plan, title: string): void {
  const changed = storePlanEntry(pid, plan, title);
  for (const [key, entry] of sessionLists) {
    if (entry.pid !== pid || !planBelongsToSession(plan, entry.sessionId)) continue;
    const nextPlans = upsertPlan(entry.plans, plan);
    if (nextPlans !== entry.plans) {
      sessionLists.set(key, { ...entry, plans: nextPlans });
    }
  }
  if (changed) bump(pid);
}

/** Reads the cached full plan list for a project/session scope, if previously fetched. */
export function getSessionPlansCache(pid: string, sessionId: string | null): SessionPlansCache | undefined {
  const hit = sessionLists.get(sessionListKey(pid, sessionId));
  return hit ? { plans: hit.plans, fetchedAt: hit.fetchedAt } : undefined;
}

/** Caches a full fetched plan list for a project/session scope and updates individual plan tab entries in a single notification. */
export function setSessionPlansCache(pid: string, sessionId: string | null, list: readonly Plan[], fetchedAt = Date.now()): readonly Plan[] {
  const sorted = sortPlansNewestFirst(list);
  const key = sessionListKey(pid, sessionId);
  const prev = sessionLists.get(key);
  const stablePlans = prev && plansEqual(prev.plans, sorted) ? prev.plans : sorted;
  // Re-insert to keep LRU/insertion order fresh and bound cache size.
  sessionLists.delete(key);
  sessionLists.set(key, { pid, sessionId, plans: stablePlans, fetchedAt });
  if (sessionLists.size > MAX_SESSION_LIST_ENTRIES) {
    const oldest = sessionLists.keys().next().value;
    if (oldest !== undefined) sessionLists.delete(oldest);
  }
  const keepIds = new Set(stablePlans.map((p) => p.id));
  const prefix = `${pid}:`;
  let changed = false;
  for (const [entryKey, entry] of plans) {
    if (!entryKey.startsWith(prefix) || keepIds.has(entry.plan.id)) continue;
    if (!planBelongsToSession(entry.plan, sessionId)) continue;
    plans.delete(entryKey);
    changed = true;
  }
  for (const p of stablePlans) {
    if (storePlanEntry(pid, p, planTitle(p.text).title)) changed = true;
  }
  if (changed) bump(pid);
  return stablePlans;
}

/** Removes cached plans for turns rewound at or after `messageId` (scoped to `sessionId` when provided). */
export function dropPlansFromTurn(pid: string, messageId: number, sessionId?: string | null): void {
  const prefix = `${pid}:`;
  const scope = sessionId ?? null;
  let changed = false;
  for (const [key, entry] of plans) {
    if (!key.startsWith(prefix) || entry.plan.turn_id < messageId) continue;
    if (scope && !planBelongsToSession(entry.plan, scope)) continue;
    plans.delete(key);
    changed = true;
  }
  for (const [key, entry] of sessionLists) {
    if (entry.pid !== pid) continue;
    if (scope && entry.sessionId && entry.sessionId !== scope) continue;
    const nextPlans = filterPlansBeforeTurn(entry.plans, messageId);
    if (nextPlans !== entry.plans) {
      sessionLists.set(key, { ...entry, plans: nextPlans });
    }
  }
  if (changed) bump(pid);
}

export function usePlanTabsRevision(pid: string): number {
  return useSyncExternalStore(
    (cb) => {
      let set = subs.get(pid);
      if (!set) subs.set(pid, (set = new Set()));
      set.add(cb);
      return () => void set.delete(cb);
    },
    () => revs.get(pid) ?? 0,
  );
}

export function usePlanTab(pid: string, planId: string): Plan | undefined {
  usePlanTabsRevision(pid);
  return getPlanTabState(pid, planId)?.plan;
}

/** Whether the project's cached plans contain a pending plan for `sessionId` (or any session when `sessionId` is null). */
export function hasPendingPlanForSession(pid: string, sessionId: string | null): boolean {
  const prefix = `${pid}:`;
  for (const [key, entry] of plans) {
    if (!key.startsWith(prefix) || entry.plan.status !== "pending") continue;
    if (planBelongsToSession(entry.plan, sessionId)) return true;
  }
  return false;
}

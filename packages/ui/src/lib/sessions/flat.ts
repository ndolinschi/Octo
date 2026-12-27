import type { GlobalSession, ProjectSession } from "@octo/agent-client";
import { sessionTriageOf } from "../triage";
import { sessionItemKey } from "./computers";
import { hasSessionMessages } from "./tree";
import { visibleSessions } from "./treeRows";

/**
 * Sessions shown in the flat "Sessions" sidebar view: every non-archived main session with activity.
 * Untouched empty default sessions are omitted so deleting the last session leaves a clean empty state
 * instead of phantom "New session" entries. Newest start first, then id: a stable order, so rows never
 * swap places under the pointer as activity moves.
 */
export function flatSessions(list: readonly GlobalSession[], _activeSessionId: string | null = null): GlobalSession[] {
  return list.filter((s) => s.kind === "main" && !s.archived && hasSessionMessages(s)).sort(byStarted);
}

/**
 * Archived sessions, which only Ctrl+K lists: the sidebar's index (the open project's rows are live) wins over the
 * `archived: true` read for the same session.
 */
export function archivedSessions(index: readonly GlobalSession[], read: readonly GlobalSession[]): GlobalSession[] {
  const known = new Set(index.map((s) => sessionItemKey(s.project_id, s.id)));
  return [...index, ...read.filter((s) => !known.has(sessionItemKey(s.project_id, s.id)))]
    .filter((s) => s.kind === "main" && s.archived && hasSessionMessages(s))
    .sort(byStarted);
}

/** Newest start first (ties: id). */
const byStarted = (a: GlobalSession, b: GlobalSession): number => b.started_at.localeCompare(a.started_at) || a.id.localeCompare(b.id);

/**
 * While the open session's project has no listed row (nothing was sent yet), its session leads the list, so the sidebar
 * still shows where the person is (D16). `openKey` is a `sessionItemKey`; it goes away with the next project.
 */
export function withOpenSession(rows: GlobalSession[], all: readonly GlobalSession[], openKey: string | null): GlobalSession[] {
  const open = all.find((s) => sessionItemKey(s.project_id, s.id) === openKey && s.kind === "main" && !s.archived);
  return open && !rows.some((s) => s.project_id === open.project_id) ? [open, ...rows] : rows;
}

/**
 * Owner decision F3 (2026-11-18): the flat list pins what needs the person on top — Home's "Needs you" (waiting for them,
 * or failed: `sessionTriageOf`) — and the rest follows; both keep the list's order (by start), so a row moves only when its
 * state does.
 */
export function pinNeedsYou(list: readonly GlobalSession[]): { needs: GlobalSession[]; rest: GlobalSession[] } {
  const needs: GlobalSession[] = [];
  const rest: GlobalSession[] = [];
  for (const s of list) (sessionTriageOf(s, false, false) === "needs" ? needs : rest).push(s);
  return { needs, rest: byProject(rest) };
}

/**
 * Decision 102: the rows after "Needs you" read under their project's name. Projects come in the order of their newest
 * session and keep the list's order inside, so the rows are the same list the keyboard walks.
 */
export function byProject<T extends { project_id: string }>(list: readonly T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const s of list) {
    const group = groups.get(s.project_id);
    if (group) group.push(s);
    else groups.set(s.project_id, [s]);
  }
  return [...groups.values()].flat();
}

/**
 * Sessions shown under an open project in "Projects and sessions" (`tree`) mode: delegates to `visibleSessions`
 * so untouched empty default sessions do not appear as undeletable "New session" rows.
 */
export function treeSessions<T extends ProjectSession>(
  list: readonly T[],
  all: boolean,
  _activeSessionId: string | null = null,
): { shown: T[]; hidden: number } {
  return visibleSessions(list, all);
}

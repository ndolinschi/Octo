/** Unsent text on its way to another project's or session's composer, which takes it when it opens. */

type PendingCrossProjectDraft = { projectId: string; sessionId: string | null; text: string };
let pendingCrossProjectDraft: PendingCrossProjectDraft | null = null;

/** Carries unsent composer text across a project switch initiated from the empty-session project selector. */
export function stashCrossProjectDraft(projectId: string, sessionId: string | null, text: string): void {
  pendingCrossProjectDraft = text ? { projectId, sessionId, text } : null;
}

/** Consumes any stashed draft intended for `(projectId, sessionId)` once mounted in the target workspace. */
export function takeCrossProjectDraft(projectId: string, sessionId: string | null): string | null {
  if (!pendingCrossProjectDraft || pendingCrossProjectDraft.projectId !== projectId) return null;
  if (pendingCrossProjectDraft.sessionId !== null && sessionId !== null && pendingCrossProjectDraft.sessionId !== sessionId) return null;
  const text = pendingCrossProjectDraft.text;
  pendingCrossProjectDraft = null;
  return text;
}

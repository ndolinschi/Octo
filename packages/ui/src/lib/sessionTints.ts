/**
 * Deterministic per-session tab tint resolution (Settings → Appearance → "Session tab tints").
 * Pure `lib/` module: structural types mirror `TabRef` (`state/workspace/layout.ts`) without importing `state/`.
 */

/** Number of distinct session tint palette slots (`--octo-session-tint-0` … `--octo-session-tint-7`). */
export const SESSION_TINT_COUNT = 8;

export type TerminalTabRef = { kind: "terminal"; terminalId: string } | { kind: "tool"; tool: "terminal" };

export type TintableTabRef =
  | { kind: "chat" }
  | { kind: "session"; sessionId: string }
  | { kind: "plan"; planId: string }
  | { kind: "agent"; agentId: string }
  | { kind: "terminal"; terminalId: string }
  | { kind: "tool"; tool: string }
  | { kind: "bot"; botId: string; section?: string | undefined }
  | { kind: "file"; key?: string }
  | { kind: "browser"; browserId?: string }
  | { kind: "run"; name?: string };

export type TabSessionContext = {
  /** Active main session shown in the `chat` tab (or `null` when none). */
  chatSessionId: string | null;
  /** Currently focused session (used by live-scoped tool tabs: `changes`, `plans`, `details`). */
  focusedSessionId: string | null;
  /** Resolves the session owning a `plan:<id>` tab. */
  planSessionId?: ((planId: string) => string | null | undefined) | undefined;
  /** Resolves the session owning an `agent:<id>` tab. */
  agentSessionId?: ((agentId: string) => string | null | undefined) | undefined;
  /** Resolves the session pinned to a terminal tab (`terminal:<id>` or `tool:terminal`). */
  terminalSessionId?: ((ref: TerminalTabRef) => string | null | undefined) | undefined;
};

const LIVE_SESSION_TOOLS = new Set(["changes", "plans", "details"]);

function nonEmpty(id: string | null | undefined): string | null {
  return id && id.length > 0 ? id : null;
}

/** Stable FNV-1a 32-bit hash mapping any `sessionId` deterministically to `0..7`. */
export function sessionTintIndex(sessionId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i += 1) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % SESSION_TINT_COUNT;
}

/** Resolves which session a tab belongs to, or `null` for project-wide tabs that receive no tint. */
export function tabSessionId(ref: TintableTabRef | null, ctx: TabSessionContext): string | null {
  if (!ref) return null;
  switch (ref.kind) {
    case "chat":
      return nonEmpty(ctx.chatSessionId);
    case "session":
      return nonEmpty(ref.sessionId);
    case "plan":
      return nonEmpty(ctx.planSessionId?.(ref.planId));
    case "agent":
      return nonEmpty(ctx.agentSessionId?.(ref.agentId));
    case "terminal":
      return nonEmpty(ctx.terminalSessionId?.(ref));
    case "tool":
      if (ref.tool === "terminal") return nonEmpty(ctx.terminalSessionId?.({ kind: "tool", tool: "terminal" }));
      return LIVE_SESSION_TOOLS.has(ref.tool) ? nonEmpty(ctx.focusedSessionId) : null;
    case "file":
    case "browser":
    case "run":
    case "bot":
      return null;
  }
}

/** Resolves a tab's deterministic tint index (`0..7`), or `undefined` when untinted. */
export function tabTintIndex(ref: TintableTabRef | null, ctx: TabSessionContext): number | undefined {
  const sid = tabSessionId(ref, ctx);
  return sid === null ? undefined : sessionTintIndex(sid);
}

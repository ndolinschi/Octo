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
  | { kind: "plugin"; pluginId: string; viewId: string }
  | { kind: "file"; key?: string }
  | { kind: "browser"; browserId?: string }
  | { kind: "run"; name?: string };

export type InstanceTabRef = Extract<TintableTabRef, { kind: "file" | "browser" | "run" }> | { kind: "tool"; tool: "browser" };

export type TabSessionContext = {
  /** Active main session shown in the `chat` tab (or `null` when none). */
  chatSessionId: string | null;
  /** Currently focused session (used by live-scoped tool tabs and as fallback for restored tabs). */
  focusedSessionId: string | null;
  /** Resolves the session owning a `plan:<id>` tab. */
  planSessionId?: ((planId: string) => string | null | undefined) | undefined;
  /** Resolves the session owning an `agent:<id>` tab. */
  agentSessionId?: ((agentId: string) => string | null | undefined) | undefined;
  /** Resolves the session pinned to a terminal tab (`terminal:<id>` or `tool:terminal`). */
  terminalSessionId?: ((ref: TerminalTabRef) => string | null | undefined) | undefined;
  /** Resolves the session pinned to an instance tab (`file:*`, `browser:*`, `tool:browser`, `run:*`) when opened from a chat. */
  instanceSessionId?: ((ref: InstanceTabRef) => string | null | undefined) | undefined;
};

/** Tool tabs that intentionally span all sessions rather than the focused session. */
const MULTI_SESSION_TOOLS = new Set(["sessions"]);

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

/**
 * Resolves which session a tab belongs to, or `null` for multi-session / bot tabs that receive no tint.
 * - `chat`, `session:<id>`, `plan:<id>`, `agent:<id>`: direct session ownership.
 * - `terminal:<id>` / `tool:terminal`: pinned session (or matching worktree session), falling back to `focusedSessionId`.
 * - `file:*`, `browser:*`, `run:*`: pinned session captured when opened, falling back to `focusedSessionId`.
 * - `tool:*` (except `tool:sessions`): live-scoped to `focusedSessionId` (matches active worktree/session view).
 * - `bot:*` and `tool:sessions`: untinted (`null`).
 */
export function tabSessionId(ref: TintableTabRef | null, ctx: TabSessionContext): string | null {
  if (!ref) return null;
  switch (ref.kind) {
    case "chat":
      return nonEmpty(ctx.chatSessionId);
    case "session":
      return nonEmpty(ref.sessionId);
    case "plan":
      return nonEmpty(ctx.planSessionId?.(ref.planId)) ?? nonEmpty(ctx.focusedSessionId);
    case "agent":
      return nonEmpty(ctx.agentSessionId?.(ref.agentId)) ?? nonEmpty(ctx.focusedSessionId);
    case "terminal":
      return nonEmpty(ctx.terminalSessionId?.(ref)) ?? nonEmpty(ctx.focusedSessionId);
    case "tool":
      if (MULTI_SESSION_TOOLS.has(ref.tool)) return null;
      if (ref.tool === "terminal") {
        return nonEmpty(ctx.terminalSessionId?.({ kind: "tool", tool: "terminal" })) ?? nonEmpty(ctx.focusedSessionId);
      }
      if (ref.tool === "browser") {
        return nonEmpty(ctx.instanceSessionId?.({ kind: "tool", tool: "browser" })) ?? nonEmpty(ctx.focusedSessionId);
      }
      return nonEmpty(ctx.focusedSessionId);
    case "file":
    case "browser":
    case "run":
      return nonEmpty(ctx.instanceSessionId?.(ref)) ?? nonEmpty(ctx.focusedSessionId);
    case "bot":
    case "plugin":
      return null;
  }
}

/** Resolves a tab's deterministic tint index (`0..7`), or `undefined` when untinted. */
export function tabTintIndex(ref: TintableTabRef | null, ctx: TabSessionContext): number | undefined {
  const sid = tabSessionId(ref, ctx);
  return sid === null ? undefined : sessionTintIndex(sid);
}

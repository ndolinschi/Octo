import type { ModeEnforcement, ProjectMode, SessionModeInfo } from "@octo/agent-client";

/** Parity B3: the legacy order Shift+Tab cycles through when connected to an older harness. */
export const MODES: readonly ProjectMode[] = ["agent", "autopilot", "ask", "plan"];

/** Default built-in Claude Code-style session modes shown before session modes load or as fallback. */
export const DEFAULT_SESSION_MODES: readonly SessionModeInfo[] = [
  {
    id: "default",
    label: "Ask before edits",
    description: "Prompts before file edits and shell commands",
    group: "builtin",
    source: "builtin",
    enforcement: "octo",
    requires_confirmation: false,
  },
  {
    id: "accept_edits",
    label: "Accept edits",
    description: "Auto-approves file edits; asks before commands",
    group: "builtin",
    source: "builtin",
    enforcement: "octo",
    requires_confirmation: false,
  },
  {
    id: "plan",
    label: "Plan",
    description: "Read-only exploration; drafts a plan to approve",
    group: "builtin",
    source: "builtin",
    enforcement: "octo",
    requires_confirmation: false,
  },
  {
    id: "bypass",
    label: "Bypass permissions",
    description: "Runs edits and commands without asking",
    group: "builtin",
    source: "builtin",
    enforcement: "octo",
    requires_confirmation: true,
  },
];

/** Normalizes legacy empty or `"agent"` mode ids to `"default"` for unified session modes. */
export function canonicalSessionMode(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "" || trimmed === "agent") return "default";
  return trimmed;
}

/** Finds a mode option by id (treating `"agent"` as `"default"` when `"default"` is listed). */
export function findSessionMode(modes: readonly SessionModeInfo[], id: string): SessionModeInfo | undefined {
  const exact = modes.find((m) => m.id === id);
  if (exact) return exact;
  const canonical = canonicalSessionMode(id);
  return modes.find((m) => m.id === canonical);
}

export type FetchedSessionModes = {
  scopeKey: string;
  modes: readonly SessionModeInfo[];
  /** Reference of `activeSession.available_modes` at the moment `modes` was fetched/updated. */
  sessionModesRef: readonly SessionModeInfo[] | undefined;
};

/**
 * Resolves the authoritative mode list for a session by preferring fresh `GET .../modes` results
 * (for example after `modes.updated` or plugin toggles) over an unchanged `activeSession.available_modes`,
 * while still honoring a newer SSE `session.mode_updated` / `session.updated` list if it arrives later.
 */
export function resolveAvailableModes(
  fetched: FetchedSessionModes | null,
  scopeKey: string,
  sessionAvailable: readonly SessionModeInfo[] | undefined,
): readonly SessionModeInfo[] {
  if (fetched !== null && fetched.scopeKey === scopeKey) {
    if (sessionAvailable !== undefined && sessionAvailable.length > 0 && sessionAvailable !== fetched.sessionModesRef) {
      return sessionAvailable;
    }
    if (fetched.modes.length > 0) return fetched.modes;
  }
  if (sessionAvailable !== undefined && sessionAvailable.length > 0) return sessionAvailable;
  return DEFAULT_SESSION_MODES;
}

/** True when switching into this mode must go through an explicit confirmation dialog (never default / never Shift+Tab). */
export function requiresModeConfirmation(
  mode: SessionModeInfo | Pick<SessionModeInfo, "requires_confirmation" | "base_mode"> | undefined,
  modeId: string,
): boolean {
  const canonical = canonicalSessionMode(modeId);
  return mode?.requires_confirmation === true || canonical === "bypass" || mode?.base_mode === "bypass";
}

/**
 * Cycles safe non-bypass modes on Shift+Tab: built-in non-bypass modes (Ask before edits -> Accept edits -> Plan),
 * falling back across safe available modes without ever cycling silently into Bypass.
 */
export function nextSafeSessionMode(current: string, modes: readonly SessionModeInfo[]): string {
  const list = modes.length > 0 ? modes : DEFAULT_SESSION_MODES;
  const safeBuiltins = list.filter((m) => m.group === "builtin" && !requiresModeConfirmation(m, m.id));
  const pool = safeBuiltins.length > 0 ? safeBuiltins : list.filter((m) => !requiresModeConfirmation(m, m.id));
  if (pool.length === 0) return "default";
  const canonical = canonicalSessionMode(current);
  const idx = pool.findIndex((m) => m.id === current || m.id === canonical);
  if (idx < 0) return pool[0]?.id ?? "default";
  return pool[(idx + 1) % pool.length]?.id ?? "default";
}

/** Human-readable badge marking native ACP mode enforcement vs Octo-enforced policy. */
export function enforcementBadge(enforcement: ModeEnforcement): string {
  return enforcement === "native" ? "Native" : "Enforced by Octo";
}

/** One short line above the composer for active non-default session modes. */
export function sessionModeNote(modeId: string, option?: SessionModeInfo): string | null {
  const canonical = canonicalSessionMode(modeId);
  if (canonical === "default" || canonical === "accept_edits") return null;
  if (canonical === "plan") return "Plan mode is read-only: messages refine the plan for you to approve before anything runs.";
  if (canonical === "bypass") return "Bypass permissions is active: file edits and commands run without asking.";
  if (canonical === "ask") return "Ask mode is read-only: no files or commands are changed.";
  if (canonical === "autopilot") return "Autopilot: a tool-less judge answers questions and continues until done.";
  if (option?.group === "mod") {
    const suffix = option.description ? ` — ${option.description}` : "";
    return `Custom mode: ${option.label}${suffix}`;
  }
  if (option?.group === "native" && option.description) {
    return `${option.label}: ${option.description}`;
  }
  return null;
}

/** One short line while a special legacy mode is on; null for Agent. */
export function modeNote(mode: ProjectMode): string | null {
  if (mode === "autopilot") return "Autopilot: a tool-less judge answers questions and continues until done.";
  if (mode === "ask") return "Ask mode is read-only: no files or commands are changed.";
  if (mode === "plan") return "Plan mode is read-only: messages refine the plan for you to approve before anything runs.";
  return null;
}

/** The next legacy mode in the cycle (Shift+Tab). */
export function nextMode(mode: ProjectMode): ProjectMode {
  const i = MODES.indexOf(mode);
  return MODES[(i + 1) % MODES.length] ?? "agent";
}

/** The mode a message is sent with: this message's choice, else the project's default, else Agent. */
export function effectiveMode(override: ProjectMode | null, projectDefault: ProjectMode | undefined): ProjectMode {
  return override ?? projectDefault ?? "agent";
}

/** Only a mode that differs from the project's default is sent as an override (the default applies anyway). */
export function modeToSend(override: ProjectMode | null, projectDefault: ProjectMode | undefined): ProjectMode | null {
  return override !== null && override !== (projectDefault ?? "agent") ? override : null;
}

import type { ProjectMode, SessionModeInfo } from "@octo/agent-client";

export const MODE_LABEL: Record<ProjectMode, string> = { agent: "Agent", autopilot: "Autopilot", ask: "Ask", plan: "Plan" };

/** What a mode does, for its menu row's tooltip. */
export const MODE_DETAIL: Record<ProjectMode, string> = {
  agent: "Reads, edits files and runs commands",
  autopilot: "Judge answers questions and keeps work moving until done",
  ask: "Answers questions, changes nothing",
  plan: "Writes a plan you approve first, changes nothing",
};

const COMPACT_LABELS: Record<string, string> = {
  default: "Ask",
  agent: "Ask",
  accept_edits: "Accept edits",
  plan: "Plan",
  bypass: "Bypass",
  ask: "Ask",
  autopilot: "Autopilot",
};

/** Compact pill label for the composer mode chip. */
export function modeChipLabel(modeId: string, option?: SessionModeInfo): string {
  if (option?.group === "mod" || option?.group === "native") return option.label;
  return COMPACT_LABELS[modeId] ?? option?.label ?? modeId;
}

/** Why approving a plan did not work, as one sentence with a next step; `refresh` says the plan should be read again. */
export function planError(code: string | null): { text: string; refresh: boolean } | null {
  if (code === "plan_not_pending") return { text: "This plan was already approved.", refresh: true };
  if (code === "turn_in_progress") return { text: "Octo is still working. Approve the plan when it finishes, or stop it first.", refresh: false };
  return null;
}

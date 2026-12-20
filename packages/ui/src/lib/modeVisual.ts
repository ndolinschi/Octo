import { canonicalSessionMode } from "./modes";

/** Stable min width for the mode pill label (widest safe built-in compact label: "Accept edits"). */
export const MODE_CHIP_MIN_WIDTH_CH = 11;

const ACCENT_CLASS: Record<string, string> = {
  default: "octo-mode-accent-ask",
  accept_edits: "octo-mode-accent-edits",
  plan: "octo-mode-accent-plan",
  ask: "octo-mode-accent-ask",
  autopilot: "octo-mode-accent-auto",
  bypass: "octo-mode-accent-bypass",
};

/** Accent class for high-contrast mode pill styling (light + dark). */
export function modeAccentClass(modeId: string): string {
  const id = canonicalSessionMode(modeId);
  return ACCENT_CLASS[id] ?? "octo-mode-accent-mod";
}

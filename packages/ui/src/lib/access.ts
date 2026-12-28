import type { AccessMode } from "@octo/agent-client";

export const ACCESS_MODES: readonly AccessMode[] = ["supervised", "accept_edits", "full"];

export const ACCESS_LABEL: Record<AccessMode, string> = {
  supervised: "Ask before edits",
  accept_edits: "Accept edits",
  full: "Bypass permissions",
};

/** The composer chip's short forms of the same names; never just "Ask", which is a mode. */
export const ACCESS_CHIP_LABEL: Record<AccessMode, string> = {
  supervised: "Ask first",
  accept_edits: "Accept edits",
  full: "Bypass",
};

export const ACCESS_DETAIL: Record<AccessMode, string> = {
  supervised: "Asks before edits and commands",
  accept_edits: "Edits files freely, asks before commands",
  full: "Runs edits and commands without asking",
};

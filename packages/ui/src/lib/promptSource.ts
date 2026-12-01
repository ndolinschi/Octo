/** How a user-role prompt was authored, from the message `command` field. */
export type PromptSource = "handoff" | "routine" | "autopilot";

export function promptSource(command?: string): PromptSource | null {
  if (command === "handoff" || command === "routine" || command === "autopilot") return command;
  return null;
}

/** Visible label and body for a non-owner prompt (handoff, routine, or Autopilot). */
export function promptSourceCopy(command: PromptSource, text: string): { label: string; text: string } {
  if (command === "autopilot") return { label: "Autopilot", text };
  if (command === "handoff") {
    const match = /^(?:Handoff from\s+)(.+?)(?:\s+[—–-]\s+)([\s\S]*)$/.exec(text);
    if (match?.[1]) return { label: `From ${match[1].trim()}`, text: (match[2] ?? "").trim() };
    return { label: "Handoff", text };
  }
  const match = /^(?:(?:Run scheduled routine|Manual test run):\s*)([\s\S]*)$/.exec(text);
  if (match?.[1]) return { label: "Routine", text: match[1].trim() };
  return { label: "Routine", text };
}

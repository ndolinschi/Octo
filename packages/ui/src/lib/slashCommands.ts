import type { OctoSlashCommand, SessionModeInfo, SlashCommands } from "@octo/agent-client";
import { MODE_LABEL } from "./modeLabels";
import { MODES, requiresModeConfirmation } from "./modes";

/**
 * Octo slash-command definitions and parsing, loaded on demand when `/` is typed or submitted
 * (kept out of `lib/slash.ts` so the initial entry chunk stays lean).
 */

/** The Octo commands a harness without `getSlashCommands` still gets (the UI-side ones only). */
export const OCTO_FALLBACK: OctoSlashCommand[] = [
  {
    name: "mode",
    description: "Choose the mode",
    args: "mode",
    available: true,
    endpoint: "ui:mode",
  },
  { name: "model", description: "Choose the model", available: true, endpoint: "ui:model" },
  { name: "memory", description: "Open what the project remembers", available: true, endpoint: "ui:memory" },
  { name: "settings", description: "Open the project's settings", available: true, endpoint: "ui:settings" },
  { name: "help", description: "What these commands do", available: true, endpoint: "ui:help" },
];

/** Addition 9: `/new`, run by the UI itself (a new session, `lib/newSession.ts`); added when a harness does not list it. */
export const NEW_COMMAND: OctoSlashCommand = {
  name: "new",
  description: "Start a new session; with text, sends it there",
  args: "text",
  available: true,
  endpoint: "ui:new",
};

/** Claude Code Desktop parity: `/btw [question]` opens the side-question panel and asks without interrupting the current session. */
export const BTW_COMMAND: OctoSlashCommand = {
  name: "btw",
  description: "Ask a side question without interrupting this session",
  args: "question",
  available: true,
  endpoint: "ui:btw",
};

/** What `/mode` can choose from: the session's own modes, or the four project modes of a harness without them. */
export type ModeSource = { sessionBacked: boolean; modes: readonly SessionModeInfo[] };
type ModeChoice = Pick<SessionModeInfo, "id" | "label" | "requires_confirmation" | "base_mode">;

export function modeChoices(mode: ModeSource): readonly ModeChoice[] {
  return mode.sessionBacked ? mode.modes : MODES.map((id) => ({ id, label: MODE_LABEL[id] }));
}

/** The mode `/mode <query>` means: an id, a name, or the only name that starts with it ("accept"). */
export function findMode(choices: readonly ModeChoice[], query: string): ModeChoice | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  const exact = choices.find((m) => m.id.toLowerCase() === q) ?? choices.find((m) => m.label.toLowerCase() === q);
  // A project mode this session does not offer is not the start of another: "ask" (changes nothing) is not "Ask before edits".
  if (exact || Object.values(MODE_LABEL).some((label) => label.toLowerCase() === q)) return exact;
  const starts = choices.filter((m) => m.label.toLowerCase().startsWith(q));
  return starts.length === 1 ? starts[0] : undefined;
}

/** The names `/mode` takes without a confirmation, for its menu row and its answer. */
export function modeNames(mode: ModeSource): string[] {
  return [
    ...new Set(
      modeChoices(mode)
        .filter((m) => !requiresModeConfirmation(m, m.id))
        .map((m) => m.label),
    ),
  ];
}

function modeDescription(mode: ModeSource): string {
  const names = modeNames(mode);
  if (names.length > 4) return `Choose ${names.slice(0, 3).join(", ")} and more`;
  return names.length > 1 ? `Choose ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}` : "Choose the mode";
}

/** The Octo commands of the menu and of `octoCommandFor`: the harness's (or the fallback), `/new`, and `/btw`, minus UI-disabled ones. */
export function octoCommands(cmds: SlashCommands | null, disabled?: ReadonlySet<string>, mode?: ModeSource | null): OctoSlashCommand[] {
  const list = cmds?.octo ?? OCTO_FALLBACK;
  const extras = [NEW_COMMAND, BTW_COMMAND].filter((cmd) => !list.some((c) => c.name === cmd.name));
  const all = extras.length > 0 ? [...list, ...extras] : list;
  const shown = disabled && disabled.size > 0 ? all.filter((c) => !disabled.has(c.name)) : all;
  // The harness describes `/mode` with the project modes, whatever this session offers.
  return mode ? shown.map((c) => (c.name === "mode" ? { ...c, description: modeDescription(mode), args: "mode" } : c)) : shown;
}

/** `/name rest` split into its parts; null for text that is not a slash command. */
export function parseSlash(text: string): { name: string; args: string } | null {
  const m = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m ? { name: (m[1] ?? "").toLowerCase(), args: (m[2] ?? "").trim() } : null;
}

/** An Octo command named by `text` that the UI runs itself instead of sending (null for an agent's command or plain text). */
export function octoCommandFor(text: string, cmds: SlashCommands | null, disabled?: ReadonlySet<string>): { command: OctoSlashCommand; args: string } | null {
  const parsed = parseSlash(text);
  if (!parsed) return null;
  const command = octoCommands(cmds, disabled).find((c) => c.name === parsed.name);
  return command?.available ? { command, args: parsed.args } : null;
}

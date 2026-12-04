import type { ThemePref } from "./theme";

/** The theme picker's choices (Settings → Appearance, a lazy chunk): apart from `theme`, which the entry imports. */
export const THEME_CHOICES = [
  { id: "system", label: "System" },
  { id: "dark", label: "Dark", description: "True jet black & monochrome contrast" },
  { id: "cursor", label: "Cursor", description: "Carbon black & warm gold" },
  { id: "grok", label: "Grok Build", description: "Obsidian black & sunset orange" },
  { id: "grok-tui", label: "Grok TUI", description: "Pitch terminal black & phosphor green" },
  { id: "claude", label: "Claude Code", description: "Deep warm espresso & terracotta" },
  { id: "codex", label: "Codex", description: "Carbon black & emerald" },
  { id: "opencode", label: "OpenCode", description: "Pitch obsidian & soft violet" },
  { id: "light", label: "Light" },
] as const satisfies readonly { id: ThemePref; label: string; description?: string }[];

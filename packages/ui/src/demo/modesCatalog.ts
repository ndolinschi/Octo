import type { LocalModRecord, ModeEnforcement, PluginModRecord, SessionModeInfo } from "@octo/agent-client";
import type { ProjectRecord } from "./store";

export const SEEDED_LOCAL_MODS: LocalModRecord[] = [
  {
    id: "reviewer",
    name: "Reviewer",
    icon: "eye",
    description: "Read-only code review mode with strict write/exec blocks",
    baseMode: "plan",
    systemPrompt: "Focus on correctness, security, edge cases, and maintainability. Do not modify files.",
    toolPolicy: {
      allow: [{ toolKind: "read" }, { toolKind: "search" }],
      deny: [{ toolKind: "write" }, { toolKind: "edit" }, { toolKind: "exec" }],
      ask: [{ toolKind: "fetch", reason: "Confirm external doc lookups during review" }],
    },
    createdAt: "2026-12-09T10:00:00Z",
    updatedAt: "2026-12-09T10:00:00Z",
  },
  {
    id: "docs-writer",
    name: "Docs writer",
    icon: "book",
    description: "May edit Markdown files only; blocks code changes and commands",
    baseMode: "accept_edits",
    systemPrompt: "Keep documentation concise, accurate, and aligned with the codebase.",
    toolPolicy: {
      allow: [
        { toolKind: "read" },
        { toolKind: "search" },
        { toolKind: "write", paths: ["*.md", "docs/**"] },
        { toolKind: "edit", paths: ["*.md", "docs/**"] },
      ],
      deny: [{ toolKind: "write" }, { toolKind: "edit" }, { toolKind: "exec" }],
    },
    createdAt: "2026-12-09T11:30:00Z",
    updatedAt: "2026-12-09T11:30:00Z",
  },
];

export const SEEDED_PLUGIN_MODS: PluginModRecord[] = [
  {
    id: "test-fixer",
    name: "Test fixer",
    icon: "flask",
    description: "Edits *_test.* files and runs test suites",
    baseMode: "accept_edits",
    pluginId: "octo.mods-pack",
    pluginName: "Mods Pack",
    enabled: true,
    systemPrompt: "Fix failing tests without altering production logic unless explicitly approved.",
    toolPolicy: {
      allow: [{ toolKind: "read" }, { toolKind: "search" }, { toolKind: "edit", paths: ["*_test.*", "*.test.*"] }, { toolKind: "exec" }],
      deny: [{ toolKind: "write" }, { toolKind: "edit" }],
    },
  },
];

const isAcpProject = (rec: ProjectRecord) => rec.project.models.orchestrator.startsWith("acp:");

/** Built-in, native (ACP) and mod modes offered for a project, in picker order. */
export function buildAvailableModes(rec: ProjectRecord, localMods: Iterable<LocalModRecord>, pluginMods: readonly PluginModRecord[]): SessionModeInfo[] {
  const acp = isAcpProject(rec);
  const nativeOrOcto: ModeEnforcement = acp ? "native" : "octo";
  const builtins: SessionModeInfo[] = [
    {
      id: "default",
      label: "Ask before edits",
      description: "Prompts before file edits and shell commands",
      group: "builtin",
      source: acp ? "acp" : "builtin",
      enforcement: nativeOrOcto,
      requires_confirmation: false,
    },
    {
      id: "accept_edits",
      label: "Accept edits",
      description: "Auto-approves in-project file edits; asks before commands",
      group: "builtin",
      source: acp ? "acp" : "builtin",
      enforcement: nativeOrOcto,
      requires_confirmation: false,
    },
    {
      id: "plan",
      label: "Plan",
      description: "Read-only exploration; produces a plan for you to approve",
      group: "builtin",
      source: acp ? "acp" : "builtin",
      enforcement: nativeOrOcto,
      requires_confirmation: false,
    },
    {
      id: "bypass",
      label: "Bypass permissions",
      description: "Runs edits and commands without asking",
      group: "builtin",
      source: acp ? "acp" : "builtin",
      enforcement: nativeOrOcto,
      requires_confirmation: true,
    },
  ];

  const natives: SessionModeInfo[] = acp
    ? [
        {
          id: "acp:dontAsk",
          label: "Don't Ask (Claude Code)",
          description: "Native agent mode that denies unapproved prompts without interrupting",
          icon: "terminal",
          group: "native",
          source: "acp",
          enforcement: "native",
          native_id: "dontAsk",
        },
      ]
    : [];

  const mods: SessionModeInfo[] = [
    ...[...localMods].map((m): SessionModeInfo => ({
      id: `mod:${m.id}`,
      label: m.name,
      ...(m.description ? { description: m.description } : {}),
      ...(m.icon ? { icon: m.icon } : {}),
      group: "mod",
      source: "local",
      enforcement: "octo",
      requires_confirmation: m.baseMode === "bypass",
      ...(m.baseMode ? { base_mode: m.baseMode } : {}),
    })),
    ...pluginMods.map((m): SessionModeInfo => ({
      id: `ext:${m.pluginId}:${m.id}`,
      label: m.name,
      ...(m.description ? { description: m.description } : {}),
      ...(m.icon ? { icon: m.icon } : {}),
      group: "mod",
      source: "plugin",
      enforcement: "octo",
      requires_confirmation: m.baseMode === "bypass",
      plugin_id: m.pluginId,
      ...(m.baseMode ? { base_mode: m.baseMode } : {}),
    })),
  ];

  return [...builtins, ...natives, ...mods];
}

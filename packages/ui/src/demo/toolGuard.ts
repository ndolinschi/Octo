import type { BlockedToolCall, Bridge, ToolGuardApi } from "@octo/agent-client";

const DEMO_BLOCKED: BlockedToolCall[] = [
  {
    id: "demo-block-1",
    timestamp: "2026-12-20T14:02:11.000Z",
    tool: "bash",
    argsPreview: '{"command": "rm -rf /tmp/demo-cache"}',
    reason: "Turn Auditor blocked a destructive shell pattern (blockedToolPatterns).",
    ruleId: "turn-auditor:rm-rf",
    pluginId: "octo.turn-auditor",
    source: "tool_pipeline",
  },
  {
    id: "demo-block-2",
    timestamp: "2026-12-20T14:05:44.000Z",
    tool: "mcp__github__create_issue",
    argsPreview: '{"title": "...", "body": "<64KB…>"}',
    reason: "Mod policy denied MCP write tools while Plan mode is active.",
    ruleId: "mod:docs-writer:deny:mcp",
    source: "tool_pipeline",
  },
  {
    id: "demo-block-3",
    timestamp: "2026-12-20T14:08:02.000Z",
    tool: "fs/write_text_file",
    argsPreview: '{"path": ".env", "content": "API_KEY=…"}',
    reason: "Writing secrets to .env is forbidden by project boundary rules.",
    ruleId: "boundary:dotenv",
    source: "boundary_check",
  },
];

export function demoBlockedForProject(projectId: string): BlockedToolCall[] {
  return DEMO_BLOCKED.map((row) => ({ ...row, projectId }));
}

export function withDemoToolGuard(base: Bridge, projectId: string | undefined, delay: () => Promise<void>): Bridge {
  if (!projectId) return base;
  const seeded = demoBlockedForProject(projectId);
  const api: ToolGuardApi = {
    listBlocked: async (input) => {
      await delay();
      let items = seeded;
      if (input?.projectId) items = items.filter((i) => i.projectId === input.projectId);
      if (input?.sessionId) items = items.filter((i) => !i.sessionId || i.sessionId === input.sessionId);
      const limit = input?.limit ?? 50;
      return { items: items.slice(0, limit), total: items.length };
    },
  };
  return { ...base, toolGuard: api };
}

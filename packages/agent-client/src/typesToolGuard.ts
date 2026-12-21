/** Where the harness decided to block a tool call (GET /v1/tool-guard/blocked and `harness.tool.blocked`). */
export type BlockedToolCallSource = "tool_pipeline" | "acp_before_tool" | "approval" | "http_middleware" | "boundary_check";

/** One blocked tool/plugin call surfaced in Tool Guard. */
export interface BlockedToolCall {
  id: string;
  timestamp: string;
  tool: string;
  argsPreview?: string;
  reason: string;
  ruleId?: string;
  pluginId?: string;
  sessionId?: string;
  projectId?: string;
  source?: BlockedToolCallSource;
}

export type ToolGuardBlockedList = {
  items: BlockedToolCall[];
  total: number;
};

export type ListBlockedToolCallsInput = {
  limit?: number;
  sessionId?: string;
  projectId?: string;
};

export interface ToolGuardApi {
  listBlocked(input?: ListBlockedToolCallsInput): Promise<ToolGuardBlockedList>;
}

import type { BlockedToolCall, BlockedToolCallSource } from "@octo/agent-client";

const SOURCES = new Set<BlockedToolCallSource>(["tool_pipeline", "acp_before_tool", "approval", "http_middleware", "boundary_check"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Parses a `BlockedToolCall` from an SSE payload or REST row; null when required fields are missing. */
export function parseBlockedToolCall(raw: unknown): BlockedToolCall | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id === "") return null;
  if (typeof raw.tool !== "string" || raw.tool === "") return null;
  if (typeof raw.reason !== "string" || raw.reason === "") return null;
  const timestamp = typeof raw.timestamp === "string" && raw.timestamp ? raw.timestamp : new Date().toISOString();
  const out: BlockedToolCall = { id: raw.id, timestamp, tool: raw.tool, reason: raw.reason };
  if (typeof raw.argsPreview === "string" && raw.argsPreview) out.argsPreview = raw.argsPreview;
  if (typeof raw.ruleId === "string" && raw.ruleId) out.ruleId = raw.ruleId;
  if (typeof raw.pluginId === "string" && raw.pluginId) out.pluginId = raw.pluginId;
  if (typeof raw.sessionId === "string" && raw.sessionId) out.sessionId = raw.sessionId;
  if (typeof raw.projectId === "string" && raw.projectId) out.projectId = raw.projectId;
  if (typeof raw.source === "string" && SOURCES.has(raw.source as BlockedToolCallSource)) {
    out.source = raw.source as BlockedToolCallSource;
  }
  return out;
}

/** Prepends `item` and removes any existing row with the same id (newest first). */
export function prependBlockedDeduped(list: readonly BlockedToolCall[], item: BlockedToolCall): BlockedToolCall[] {
  const next = list.filter((e) => e.id !== item.id);
  return [item, ...next];
}

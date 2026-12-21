import type { BlockedToolCall, BlockedToolCallSource } from "@octo/agent-client";

const SOURCES = new Set<BlockedToolCallSource>(["tool_pipeline", "acp_before_tool", "approval", "http_middleware", "boundary_check"]);

export const BLOCKED_LIST_MAX = 256;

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

export type BlockedListScope = { projectId: string; sessionId: string | null };

/** Filters blocked rows the same way the harness list API applies `projectId` / `sessionId`. */
export function matchesBlockedScope(row: BlockedToolCall, scope: BlockedListScope): boolean {
  const projectId = scope.projectId.trim();
  const sessionId = scope.sessionId?.trim() ?? "";
  const rowProject = row.projectId?.trim() ?? "";
  const rowSession = row.sessionId?.trim() ?? "";
  if (projectId && (!rowProject || rowProject !== projectId)) return false;
  if (sessionId && (!rowSession || rowSession !== sessionId)) return false;
  return true;
}

/** Validates each REST list row; drops malformed entries instead of merging them. */
export function parseBlockedList(rows: readonly unknown[]): BlockedToolCall[] {
  const out: BlockedToolCall[] = [];
  for (const raw of rows) {
    const row = parseBlockedToolCall(raw);
    if (row) out.push(row);
  }
  return out;
}

/** Prepends `item` and removes any existing row with the same id (newest first). */
export function prependBlockedDeduped(list: readonly BlockedToolCall[], item: BlockedToolCall): BlockedToolCall[] {
  const next = list.filter((e) => e.id !== item.id);
  return [item, ...next].slice(0, BLOCKED_LIST_MAX);
}

/** Merges REST history with live SSE rows: live wins on duplicate ids, capped at {@link BLOCKED_LIST_MAX}. */
export function mergeBlockedDeduped(live: readonly BlockedToolCall[], fetched: readonly BlockedToolCall[]): BlockedToolCall[] {
  const byId = new Map<string, BlockedToolCall>();
  for (const row of live) byId.set(row.id, row);
  for (const row of fetched) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  const ordered: BlockedToolCall[] = [];
  const seen = new Set<string>();
  for (const row of live) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    ordered.push(byId.get(row.id)!);
  }
  for (const row of fetched) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    ordered.push(byId.get(row.id)!);
  }
  return ordered.slice(0, BLOCKED_LIST_MAX);
}

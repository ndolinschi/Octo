import { BridgeError } from "./client";
import type { AbortSignalLike } from "./client";
import type { ListBlockedToolCallsInput, ToolGuardApi, ToolGuardBlockedList } from "./typesToolGuard";

export type ToolGuardClientContext = {
  request: (method: string, path: string, body?: unknown, signal?: AbortSignalLike) => Promise<unknown>;
};

function queryString(params: ListBlockedToolCallsInput | undefined): string {
  if (!params) return "";
  const parts: string[] = [];
  if (params.limit !== undefined) parts.push(`limit=${encodeURIComponent(String(params.limit))}`);
  if (params.sessionId) parts.push(`sessionId=${encodeURIComponent(params.sessionId)}`);
  if (params.projectId) parts.push(`projectId=${encodeURIComponent(params.projectId)}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function createToolGuardApi(ctx: ToolGuardClientContext): ToolGuardApi {
  return {
    async listBlocked(input) {
      try {
        const body = await ctx.request("GET", `/v1/tool-guard/blocked${queryString(input)}`);
        if (!isRecord(body) || !Array.isArray(body.items)) {
          throw new BridgeError(0, "invalid_response", 'missing "items" in tool-guard response');
        }
        return body as ToolGuardBlockedList;
      } catch (e) {
        if (e instanceof BridgeError && e.status === 404) {
          return { items: [], total: 0 };
        }
        throw e;
      }
    },
  };
}

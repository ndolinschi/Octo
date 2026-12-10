/**
 * Lazy-loaded HTTP implementation of `ModesApi` (`/v1/modes`).
 * Imported dynamically by `createHttpBridge` on first use so initial bundle size stays flat.
 */
import { BridgeError, type AbortSignalLike, type BinaryFetchLike, type FetchResponseLike } from "./client";
import type { ExportedModZip, LocalModRecord, ModeSpec, ModesApi, ModesListResponse, PluginModRecord } from "./typesModes";

export type ModesClientContext = {
  request: (method: string, path: string, body?: unknown, signal?: AbortSignalLike) => Promise<unknown>;
  unwrap: <T>(promise: Promise<unknown>, key: string) => Promise<T>;
  base: string;
  token: string;
  binaryFetch: () => BinaryFetchLike;
  fail: (status: number, text: string) => BridgeError;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseLocalMod(body: unknown): LocalModRecord {
  if (!isRecord(body)) {
    throw new BridgeError(0, "invalid_response", 'missing "mode" in response');
  }
  const candidate = "mode" in body ? body.mode : body;
  if (!isRecord(candidate) || typeof candidate.id !== "string" || typeof candidate.name !== "string") {
    throw new BridgeError(0, "invalid_response", 'missing "mode" in response');
  }
  return candidate as LocalModRecord;
}

function filenameFromHeader(disposition: string | null | undefined, id: string): string {
  if (disposition) {
    const quoted = /filename="([^"]+)"/i.exec(disposition);
    if (quoted?.[1]) return quoted[1];
    const bare = /filename=([^;\s]+)/i.exec(disposition);
    if (bare?.[1]) return bare[1];
  }
  return `${id}.zip`;
}

export function createModesApi(ctx: ModesClientContext): ModesApi {
  const { request, base, token, binaryFetch, fail } = ctx;
  const enc = encodeURIComponent;

  return {
    list: async (): Promise<ModesListResponse> => {
      const body = await request("GET", "/v1/modes");
      if (!isRecord(body)) {
        throw new BridgeError(0, "invalid_response", 'missing "modes" in response');
      }
      const modes = Array.isArray(body.modes) ? (body.modes as LocalModRecord[]) : [];
      const pluginModes = Array.isArray(body.pluginModes) ? (body.pluginModes as PluginModRecord[]) : [];
      return { modes, pluginModes };
    },
    create: async (spec: ModeSpec): Promise<LocalModRecord> => parseLocalMod(await request("POST", "/v1/modes", spec)),
    update: async (id: string, spec: ModeSpec): Promise<LocalModRecord> => parseLocalMod(await request("PUT", `/v1/modes/${enc(id)}`, spec)),
    remove: async (id: string): Promise<{ deleted: true; id: string }> => {
      const body = await request("DELETE", `/v1/modes/${enc(id)}`);
      if (body === undefined) return { deleted: true, id };
      if (!isRecord(body) || body.deleted !== true) {
        throw new BridgeError(0, "invalid_response", 'missing "deleted" in response');
      }
      return { deleted: true, id: typeof body.id === "string" && body.id !== "" ? body.id : id };
    },
    exportZip: async (id: string): Promise<ExportedModZip> => {
      const doFetch = binaryFetch();
      const headers: Record<string, string> = {};
      if (token !== "") headers.Authorization = `Bearer ${token}`;
      let res: FetchResponseLike;
      let errText = "";
      let data: ArrayBuffer | undefined;
      try {
        res = await doFetch(`${base}/v1/modes/${enc(id)}/export`, { method: "GET", headers });
        if (!res.ok) {
          errText = await res.text();
        } else if (res.arrayBuffer) {
          data = await res.arrayBuffer();
        }
      } catch (e) {
        throw new BridgeError(0, "network_error", e instanceof Error ? e.message : String(e));
      }
      if (!res.ok) throw fail(res.status, errText);
      if (!data) throw new BridgeError(0, "invalid_response", "this fetch cannot read binary bodies");
      return {
        data,
        filename: filenameFromHeader(res.headers?.get("content-disposition"), id),
        type: res.headers?.get("content-type") ?? "application/zip",
      };
    },
  };
}

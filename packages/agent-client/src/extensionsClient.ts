/**
 * Lazy-loaded HTTP + SSE implementation of `ExtensionsApi`.
 * Imported dynamically by `createHttpBridge` on first use so the initial client bundle stays lean.
 */
import {
  BridgeError,
  type AbortSignalLike,
  type BinaryFetchLike,
  type EventSourceLike,
  type FetchResponseLike,
  type StreamHandle,
  type TimersLike,
} from "./client";
import { watchStream } from "./streamWatch";
import type { ExtensionRecord, ExtensionsApi, PluginEventEnvelope } from "./typesExtensions";

export type ExtensionsClientContext = {
  request: (method: string, path: string, body?: unknown, signal?: AbortSignalLike) => Promise<unknown>;
  unwrap: <T>(promise: Promise<unknown>, key: string) => Promise<T>;
  base: string;
  token: string;
  binaryFetch: () => BinaryFetchLike;
  fail: (status: number, text: string) => BridgeError;
  openStream: (path: string) => EventSourceLike;
  timers?: TimersLike | undefined;
  streamStaleMs?: number | undefined;
};

type TextDecoderLike = { decode(input?: ArrayBuffer): string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseExtensionRecord(body: unknown): ExtensionRecord {
  if (!isRecord(body)) {
    throw new BridgeError(0, "invalid_response", 'missing "extension" in response');
  }
  if ("extension" in body) {
    if (!isRecord(body.extension)) {
      throw new BridgeError(0, "invalid_response", 'missing "extension" in response');
    }
    return body.extension as ExtensionRecord;
  }
  if (typeof body.id === "string" && (typeof body.status === "string" || typeof body.enabled === "boolean")) {
    return body as ExtensionRecord;
  }
  throw new BridgeError(0, "invalid_response", 'missing "extension" in response');
}

function parsePluginEvent(data: unknown): PluginEventEnvelope | undefined {
  if (typeof data !== "string" || data === "") return undefined;
  const parsed = parseJson(data);
  if (!isRecord(parsed) || typeof parsed.type !== "string" || parsed.type === "") return undefined;
  return parsed as PluginEventEnvelope;
}

function toStreamError(err: unknown): BridgeError {
  if (err instanceof BridgeError) return err;
  if (err instanceof Error) return new BridgeError(0, "stream_error", err.message || "Extensions event stream error");
  return new BridgeError(0, "stream_error", typeof err === "string" && err ? err : "Extensions event stream error");
}

function cleanAssetPath(assetPath: string): string {
  if (assetPath.includes("\\") || assetPath.includes("\0")) {
    throw new BridgeError(0, "invalid_request", "invalid extension asset path");
  }
  const parts: string[] = [];
  for (const seg of assetPath.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new BridgeError(0, "invalid_request", "invalid extension asset path");
    }
    parts.push(encodeURIComponent(seg));
  }
  if (parts.length === 0) {
    throw new BridgeError(0, "invalid_request", "extension asset path is empty");
  }
  return parts.join("/");
}

function decodeUtf8(buf: ArrayBuffer): string {
  const Decoder = (globalThis as { TextDecoder?: new (label?: string) => TextDecoderLike }).TextDecoder;
  if (!Decoder) {
    throw new BridgeError(0, "invalid_response", "TextDecoder is not available");
  }
  return new Decoder("utf-8").decode(buf);
}

export function createExtensionsApi(ctx: ExtensionsClientContext): ExtensionsApi {
  const { request, unwrap, base, token, binaryFetch, fail, openStream, timers, streamStaleMs } = ctx;
  const enc = encodeURIComponent;
  const extPath = (id: string) => `/v1/extensions/${enc(id)}`;

  return {
    list: async () => {
      const items = await unwrap<unknown>(request("GET", "/v1/extensions"), "extensions");
      if (!Array.isArray(items)) {
        throw new BridgeError(0, "invalid_response", 'missing "extensions" in response');
      }
      return items as ExtensionRecord[];
    },
    get: async (id) => {
      const ext = await unwrap<unknown>(request("GET", extPath(id)), "extension");
      if (!isRecord(ext)) {
        throw new BridgeError(0, "invalid_response", 'missing "extension" in response');
      }
      return ext as ExtensionRecord;
    },
    installZip: async (bytes, opts) => {
      const doFetch = binaryFetch();
      const headers: Record<string, string> = { "Content-Type": "application/zip" };
      if (token !== "") headers.Authorization = `Bearer ${token}`;
      const q = opts?.enable === undefined ? "" : `?enable=${opts.enable ? "true" : "false"}`;
      let res: FetchResponseLike;
      let text: string;
      try {
        res = await doFetch(`${base}/v1/extensions/install${q}`, { method: "POST", headers, body: bytes });
        text = await res.text();
      } catch (e) {
        throw new BridgeError(0, "network_error", e instanceof Error ? e.message : String(e));
      }
      if (!res.ok) throw fail(res.status, text);
      const parsed = parseJson(text);
      if (parsed === undefined && text.trim() !== "") {
        throw new BridgeError(0, "invalid_response", "Octo's local service sent an answer that could not be read.");
      }
      if (!isRecord(parsed) || !isRecord(parsed.extension)) {
        throw new BridgeError(0, "invalid_response", 'missing "extension" in response');
      }
      return parsed.extension as ExtensionRecord;
    },
    enable: async (id) => parseExtensionRecord(await request("POST", `${extPath(id)}/enable`)),
    disable: async (id) => parseExtensionRecord(await request("POST", `${extPath(id)}/disable`)),
    uninstall: async (id) => {
      const body = await request("DELETE", extPath(id));
      if (body === undefined) return { deleted: true, id };
      if (!isRecord(body) || body.deleted !== true) {
        throw new BridgeError(0, "invalid_response", 'missing "deleted" in response');
      }
      return {
        deleted: true,
        id: typeof body.id === "string" && body.id !== "" ? body.id : id,
      };
    },
    getConfig: async (id) => {
      const body = await request("GET", `${extPath(id)}/config`);
      if (!isRecord(body) || !isRecord(body.config)) {
        throw new BridgeError(0, "invalid_response", 'missing "config" in response');
      }
      return {
        config: body.config,
        ...(isRecord(body.schema) ? { schema: body.schema } : {}),
      };
    },
    setConfig: async (id, config) => parseExtensionRecord(await request("PUT", `${extPath(id)}/config`, { config })),
    fetchAssetText: async (id, assetPath) => {
      const cleanPath = cleanAssetPath(assetPath);
      const doFetch = binaryFetch();
      const headers: Record<string, string> = {};
      if (token !== "") headers.Authorization = `Bearer ${token}`;
      let res: FetchResponseLike;
      let errText = "";
      let buf: ArrayBuffer | undefined;
      let fallbackText: string | undefined;
      try {
        res = await doFetch(`${base}${extPath(id)}/assets/${cleanPath}`, { method: "GET", headers });
        if (!res.ok) {
          errText = await res.text();
        } else if (res.arrayBuffer) {
          buf = await res.arrayBuffer();
        } else {
          fallbackText = await res.text();
        }
      } catch (e) {
        throw new BridgeError(0, "network_error", e instanceof Error ? e.message : String(e));
      }
      if (!res.ok) throw fail(res.status, errText);
      if (buf !== undefined) return decodeUtf8(buf);
      return fallbackText ?? "";
    },
    callRpc: <T = unknown>(id: string, method: string, params?: unknown) =>
      unwrap<T>(request("POST", `${extPath(id)}/rpc/${enc(method)}`, params === undefined ? {} : { params }), "result"),
    emitEvent: async (id, input) => {
      const ev = await unwrap<unknown>(request("POST", `${extPath(id)}/events`, input), "event");
      if (!isRecord(ev) || typeof ev.type !== "string") {
        throw new BridgeError(0, "invalid_response", 'missing "event" in response');
      }
      return ev as PluginEventEnvelope;
    },
    reportError: async (id, input) => parseExtensionRecord(await request("POST", `${extPath(id)}/error`, input)),
    subscribeEvents(onEvent, onError, onOpen) {
      let lastSeq = 0;
      const forwardError = onError ? (err: unknown) => onError(toStreamError(err)) : undefined;
      const h: StreamHandle = {
        seen: 0,
        source: null,
        open: () => {
          const s = openStream("/v1/extensions/events");
          const alive = () => (h.seen = timers?.now() ?? Date.now());
          h.source = s;
          alive();
          s.onopen = () => {
            lastSeq = 0;
            alive();
            onOpen?.();
          };
          s.onerror = (err) => {
            forwardError?.(err);
            if (s.readyState === 2 && h.source === s) h.refused?.();
          };
          s.addEventListener("heartbeat", alive);
          s.addEventListener("bus.event", (ev) => {
            alive();
            const event = parsePluginEvent(ev.data);
            if (!event) return;
            if (typeof event.seq === "number" && event.seq > 0) {
              if (event.seq === 1 && lastSeq > 1) lastSeq = 1;
              else if (event.seq <= lastSeq) return;
              else lastSeq = event.seq;
            }
            onEvent(event);
          });
        },
      };
      h.open();
      const stop = watchStream(h, forwardError, timers, streamStaleMs);
      return () => {
        stop();
        const s = h.source;
        h.source = null;
        if (s) {
          s.onopen = null;
          s.onerror = null;
          s.close();
        }
      };
    },
  };
}

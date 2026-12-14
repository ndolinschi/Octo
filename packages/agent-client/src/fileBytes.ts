import { BridgeError, toBridgeError, type Bridge, type FetchLike, type HttpBridgeOptions } from "./client";
import { fileBytesReader, parseFileBytes, type FileBytes, type FileBytesReader } from "./fileBytesReader";

export { fileBytesReader, parseFileBytes, type FileBytes, type FileBytesReader };

/** Adds `readFileBytes` to an HTTP bridge, reaching the harness with the same base URL and token. */
export function withFileBytes<B extends Bridge>(bridge: B, options: Pick<HttpBridgeOptions, "baseUrl" | "token" | "fetch">): B & FileBytesReader {
  const base = options.baseUrl.replace(/\/+$/, "");
  const token = (options.token ?? "").trim();
  const readFileBytes: FileBytesReader["readFileBytes"] = async (projectId, folder, path, opts) => {
    const doFetch = options.fetch ?? globalFetch();
    const ws = opts?.workspaceId && opts.workspaceId !== "shared" ? `&workspace=${encodeURIComponent(opts.workspaceId)}` : "";
    const url = `${base}/v1/projects/${encodeURIComponent(projectId)}/files/content?folder=${encodeURIComponent(folder)}&path=${encodeURIComponent(path)}&encoding=base64${ws}`;
    let status: number;
    let ok: boolean;
    let text: string;
    try {
      const res = await doFetch(url, token === "" ? { method: "GET" } : { method: "GET", headers: { Authorization: `Bearer ${token}` } });
      status = res.status;
      ok = res.ok;
      text = await res.text();
    } catch (e) {
      throw new BridgeError(0, "network_error", e instanceof Error ? e.message : String(e));
    }
    if (!ok) throw toBridgeError(status, text);
    const body = parseJson(text);
    return parseFileBytes(body);
  };
  return { ...bridge, readFileBytes };
}

function globalFetch(): FetchLike {
  const f = (globalThis as { fetch?: FetchLike }).fetch;
  if (!f) throw new BridgeError(0, "network_error", "fetch is not available");
  return (url, init) => f(url, init);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON: the caller reports the status with the text's first words.
    return undefined;
  }
}

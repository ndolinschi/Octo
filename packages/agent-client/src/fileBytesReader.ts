import { BridgeError } from "./client";
import type { FileStat } from "./types";

/** A file's bytes, base64-encoded (`GET …/files/content?encoding=base64`): any file, same roots, path checks and 2 MiB limit as text. */
export type FileBytes = FileStat & { content: string; encoding: "base64" };

/** The optional bridge method that returns a file's bytes; the UI uses it to preview images. */
export type FileBytesReader = {
  readFileBytes(projectId: string, folder: string, path: string, opts?: { workspaceId?: string }): Promise<FileBytes>;
};

/** The bridge's byte reader, when it has one (the HTTP bridge after {@link withFileBytes}, the demo bridge). */
export function fileBytesReader(bridge: object): FileBytesReader["readFileBytes"] | undefined {
  if (!("readFileBytes" in bridge)) return undefined;
  const fn: unknown = bridge.readFileBytes;
  if (typeof fn !== "function") return undefined;
  return (projectId, folder, path, opts) => Promise.resolve(fn.call(bridge, projectId, folder, path, opts)).then(parseFileBytes);
}

/** Validates an answer: a {@link FileBytes} or an `invalid_response` error. */
export function parseFileBytes(body: unknown): FileBytes {
  if (
    isRecord(body) &&
    typeof body.content === "string" &&
    body.encoding === "base64" &&
    typeof body.folder === "string" &&
    typeof body.path === "string" &&
    typeof body.size === "number" &&
    typeof body.mtime === "string"
  ) {
    return { folder: body.folder, path: body.path, size: body.size, mtime: body.mtime, content: body.content, encoding: "base64" };
  }
  throw new BridgeError(0, "invalid_response", "Octo's local service sent an answer that could not be read.");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

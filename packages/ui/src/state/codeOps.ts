import type { Bridge, ErrorAction, FileChangedEvent, FileEntry } from "@octo/agent-client";
import type { EditorBuffers } from "../lib/buffers";
import { fileKey, normalizePath, type FileKey } from "../lib/files";
import { errorCode, errorMessage, structuredError } from "../lib/format";
import {
  isDirExpanded,
  nearestListedAncestor,
  normalizeWorkspaceId,
  planFileChanged,
  type DirState as BaseDirState,
  type FileStatus,
  type OpenFile as BaseOpenFile,
} from "./dirCache";
import { walkFolders } from "./fileWalk";

/** Structured error details preserved for file/directory operations so recovery UI can show hints, commands, and details. */
export type FileErrorDetail = {
  code: string | null;
  message: string;
  hint?: string;
  command?: string;
  action?: ErrorAction;
  details?: string;
};

export type FileNotice =
  | { kind: "conflict" }
  | { kind: "save_error"; message: string; errorDetail?: FileErrorDetail | null }
  | { kind: "reload_error"; message: string; errorDetail?: FileErrorDetail | null }
  | { kind: "changed" };

export type OpenFile = Omit<BaseOpenFile, "notice"> & {
  /** Non-shared worktree workspace id the buffer was loaded from or saved to (`undefined` = main checkout). */
  workspaceId?: string | undefined;
  errorDetail?: FileErrorDetail | null;
  notice: FileNotice | null;
};

export type DirState = BaseDirState & {
  errorDetail?: FileErrorDetail | null;
};

/** Extracts structured bridge error fields (code, message, hint, command, action, details) from any thrown value. */
export function toFileError(e: unknown): FileErrorDetail {
  const s = structuredError(e);
  const code = errorCode(e);
  if (s) return { ...s, code };
  return { code, message: errorMessage(e) };
}

/** Loads a file's contents into the open-file state and editor buffer. */
export async function loadOpenFile(params: {
  bridge: Bridge;
  projectId: string;
  key: FileKey;
  folder: string;
  path: string;
  opts: { workspaceId: string } | undefined;
  restored: boolean;
  isCurrent(): boolean;
  buffers: EditorBuffers;
  patch(key: FileKey, next: Partial<OpenFile>): void;
  onGone(key: FileKey): void;
}): Promise<void> {
  const wsId = params.opts?.workspaceId;
  try {
    const fc = await params.bridge.readFile(params.projectId, params.folder, params.path, params.opts);
    if (!params.isCurrent()) return;
    params.patch(params.key, { status: "ready", workspaceId: wsId, content: fc.content, mtime: fc.mtime, error: null, errorDetail: null, notice: null });
    params.buffers.replace(params.key, fc.content);
  } catch (e) {
    if (!params.isCurrent()) return;
    const detail = toFileError(e);
    const code = detail.code ?? "";
    if (params.restored && code === "not_found") return params.onGone(params.key);
    const status: FileStatus = code === "file_too_large" ? "too_large" : code === "binary_file" ? "binary" : "error";
    params.patch(params.key, { status, workspaceId: wsId, error: detail.message, errorDetail: detail, notice: null });
  }
}

/** Reloads an open file from disk, replacing its buffer and clearing any conflict notice. */
export async function reloadOpenFile(params: {
  bridge: Bridge;
  projectId: string;
  file: OpenFile;
  opts: { workspaceId: string } | undefined;
  isCurrent(): boolean;
  buffers: EditorBuffers;
  patch(key: FileKey, next: Partial<OpenFile>): void;
}): Promise<void> {
  const { file: f } = params;
  const wsId = params.opts?.workspaceId;
  try {
    const fc = await params.bridge.readFile(params.projectId, f.folder, f.path, params.opts);
    if (!params.isCurrent()) return;
    params.patch(f.key, { status: "ready", workspaceId: wsId, content: fc.content, mtime: fc.mtime, notice: null, error: null, errorDetail: null });
    params.buffers.replace(f.key, fc.content);
  } catch (e) {
    if (!params.isCurrent()) return;
    const detail = toFileError(e);
    params.patch(f.key, { notice: { kind: "reload_error", message: detail.message, errorDetail: detail } });
  }
}

/** Lists a directory from disk and commits the result unless a newer load/eviction superseded it. */
export async function loadDirectory(params: {
  bridge: Bridge;
  projectId: string;
  folder: string;
  path: string;
  opts: { workspaceId: string } | undefined;
  quiet: boolean;
  isCurrent(): boolean;
  prev(): DirState | undefined;
  write(state: DirState): void;
}): Promise<FileEntry[] | null> {
  try {
    const entries = await params.bridge.listFiles(params.projectId, params.folder, params.path, params.opts);
    if (!params.isCurrent()) return null;
    params.write({ status: "ready", entries, error: null, errorDetail: null });
    return entries;
  } catch (e) {
    if (!params.isCurrent()) return null;
    const prev = params.prev();
    if (params.quiet && prev?.status === "ready") return prev.entries;
    const detail = toFileError(e);
    params.write({ status: "error", entries: [], error: detail.message, errorDetail: detail });
    return null;
  }
}

/**
 * Breadth-first walk of a project's folders for Filter files, `@` mentions, TabPicker, and FileLink.
 * Loaded lazily on the first `indexFiles()` call so the initial bundle stays slim.
 */
export async function runFileIndex(params: {
  bridge: Bridge;
  projectId: string;
  folders: readonly string[];
  opts: { workspaceId: string } | undefined;
  force: boolean;
  isCurrent(): boolean;
  getKnown(key: string): DirState | undefined;
  dirGen: Map<string, number>;
  mergeDirs(patch: Record<string, DirState>): void;
}): Promise<boolean> {
  let batchPatch: Record<string, { state: DirState; gen: number }> = {};
  const flush = () => {
    if (!params.isCurrent()) return;
    const applied: Record<string, DirState> = {};
    for (const [k, v] of Object.entries(batchPatch)) {
      if ((params.dirGen.get(k) ?? 0) === v.gen) applied[k] = v.state;
    }
    batchPatch = {};
    if (Object.keys(applied).length) params.mergeDirs(applied);
  };
  const partial = await walkFolders(
    params.folders,
    async (folder, path) => {
      const key = fileKey(folder, path);
      if (!params.force) {
        const known = params.getKnown(key);
        if (known?.status === "ready") return known.entries;
      }
      const gen = params.dirGen.get(key) ?? 0;
      try {
        const entries: FileEntry[] = await params.bridge.listFiles(params.projectId, folder, path, params.opts);
        if (!params.isCurrent() || (params.dirGen.get(key) ?? 0) !== gen) return null;
        batchPatch[key] = { state: { status: "ready", entries, error: null, errorDetail: null }, gen };
        return entries;
      } catch {
        return null;
      }
    },
    flush,
  );
  flush();
  return partial;
}

/** Saves an open editor file with optimistic mtime checking and conflict/error reporting. */
export async function saveOpenFile(params: {
  bridge: Bridge;
  projectId: string;
  file: OpenFile;
  buffers: EditorBuffers;
  saving: Set<string>;
  workspaceId: string | undefined;
  overwrite: boolean;
  patch(key: FileKey, next: Partial<OpenFile>): void;
}): Promise<boolean> {
  const { bridge, projectId, file: f, buffers, saving, workspaceId, overwrite, patch } = params;
  const key = f.key;
  saving.add(key);
  const content = buffers.value(key) ?? f.content;
  const version = buffers.version(key);
  patch(key, { saving: true, notice: null });
  try {
    const stat = await bridge.writeFile(projectId, {
      folder: f.folder,
      path: f.path,
      content,
      ...(overwrite ? {} : { expected_mtime: f.mtime }),
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    });
    patch(key, { saving: false, workspaceId, content, mtime: stat.mtime });
    if (version !== null) buffers.markSaved(key, version);
    return true;
  } catch (e) {
    const detail = toFileError(e);
    const conflict = detail.code === "file_changed";
    patch(key, {
      saving: false,
      notice: conflict ? { kind: "conflict" } : { kind: "save_error", message: detail.message, errorDetail: detail },
    });
    return false;
  } finally {
    saving.delete(key);
  }
}

/**
 * Handles a live `file.changed` SSE event: reloads expanded affected directories, evicts collapsed cached directories
 * so expanding them reads fresh entries from disk, updates compact-folder ancestors (decision 98), and refreshes any
 * matching open editor buffer.
 */
export function handleFileChanged(params: {
  event: FileChangedEvent;
  workspaceId: string | undefined;
  isCurrent(): boolean;
  bridge: Bridge;
  projectId: string;
  dirs: () => Readonly<Record<string, DirState>>;
  expanded: () => Readonly<Record<string, boolean>>;
  files: () => readonly OpenFile[];
  saving: ReadonlySet<string>;
  buffers: EditorBuffers;
  invalidateIndex(): void;
  evictDirs(keys: readonly FileKey[]): void;
  loadDir(folder: string, path: string, quiet?: boolean): Promise<FileEntry[] | null>;
  patch(key: FileKey, next: Partial<OpenFile>): void;
  retryOpen(key: FileKey): void;
}): void {
  const { event, workspaceId, isCurrent, bridge, projectId } = params;
  if (!isCurrent() || normalizeWorkspaceId(event.workspace_id) !== workspaceId) return;
  params.invalidateIndex();
  const path = normalizePath(event.path);
  const { dirPath, listed, shown, evict } = planFileChanged(params.dirs(), params.expanded(), event.folder, path);
  if (evict.length) params.evictDirs(evict);
  void (async () => {
    const before = listed?.entries.length ?? 0;
    const after = shown ? ((await params.loadDir(event.folder, dirPath, true))?.length ?? before) : before;
    if (!isCurrent()) return;
    // Decision 98: a directory that is not listed, collapsed, or holds (held) one entry may sit in a compact row,
    // whose `chain` hint comes from the nearest listed ancestor: reload (or evict if collapsed) that ancestor too.
    if (!dirPath || (listed && shown && before > 1 && after > 1)) return;
    const ancestor = nearestListedAncestor(params.dirs(), event.folder, dirPath);
    if (!ancestor) return;
    if (isDirExpanded(params.expanded(), ancestor.key)) void params.loadDir(event.folder, ancestor.path, true);
    else params.evictDirs([ancestor.key]);
  })();
  const key = fileKey(event.folder, path);
  const f = params.files().find((x) => x.key === key);
  // While saving, our own write is in flight; ignore events for dirty buffers belonging to another worktree.
  if (!f || f.workspaceId !== workspaceId || params.saving.has(key) || f.status === "loading") return;
  if (f.status !== "ready") return params.retryOpen(key);
  const opts = workspaceId ? { workspaceId } : undefined;
  void bridge.readFile(projectId, f.folder, f.path, opts).then(
    (fc) => {
      if (!isCurrent()) return;
      const now = params.files().find((x) => x.key === key);
      if (!now || params.saving.has(key) || fc.mtime === now.mtime) return;
      if (now.modified) {
        if (params.buffers.value(key) === fc.content) {
          params.patch(key, { content: fc.content, mtime: fc.mtime });
          params.buffers.replace(key, fc.content);
        } else params.patch(key, { notice: { kind: "changed" } });
        return;
      }
      params.patch(key, { content: fc.content, mtime: fc.mtime });
      params.buffers.replace(key, fc.content);
    },
    () => undefined,
  );
}

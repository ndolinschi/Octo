import { memo, useEffect, type ReactNode } from "react";
import { fileLookup, looksLikePath, resolveFileRef, type FileRef } from "../../lib/fileLinks";
import { isAgentPlanPath } from "../../lib/planTitle";
import { useOptionalCode } from "../../state/code";
import { useOptionalProject } from "../../state/project";
import { hasKeptFilesFor } from "../../state/projectCache";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { fileIcon } from "../primitives/fileIcons";
import { Glyph } from "../primitives/Glyph";
import { InlineButton } from "../primitives/InlineButton";

type FlatFile = { folder: string; path: string };
const keptFlatCache = new WeakMap<Map<string, readonly string[]>, { refs: readonly (readonly string[])[]; files: FlatFile[] }>();

function cachedKeptFiles(map: Map<string, readonly string[]>): FlatFile[] {
  const hit = keptFlatCache.get(map);
  if (hit && hit.refs.length === map.size) {
    let same = true;
    let i = 0;
    for (const paths of map.values()) {
      if (hit.refs[i++] !== paths) {
        same = false;
        break;
      }
    }
    if (same) return hit.files;
  }
  const files: FlatFile[] = [];
  const refs: (readonly string[])[] = [];
  for (const [folder, paths] of map) {
    refs.push(paths);
    for (const path of paths) files.push({ folder, path });
  }
  keptFlatCache.set(map, { refs, files });
  return files;
}

/**
 * Resolves a path-like string against the project's lazily loaded file index (decision 19).
 * Returns its resolved target, tooltip, and opener, or null until the index loads / when nothing matches.
 */
export function useFileRef(text: string | null): { ref: FileRef; title: string; open(): void } | null {
  const code = useOptionalCode();
  const ws = useOptionalWorkspace();
  const agentPlan = text !== null && isAgentPlanPath(text);
  const candidate = text !== null && !agentPlan && looksLikePath(text);
  const status = code?.fileIndex.status;
  const indexFiles = code?.indexFiles;
  useEffect(() => {
    if (candidate && status === "idle") indexFiles?.();
  }, [candidate, status, indexFiles]);
  // Decision 99: until this view's walk is done, the files as last walked for this workspace (a project shown again, or read
  // before it was shown), so a link is a link in the first frame; `CodeProvider` keeps `kept.files` updated per completed walk.
  const kept = useOptionalProject()?.kept;
  const done = status === "done";
  const loaded = code?.loadedFiles;
  const files = !done && hasKeptFilesFor(kept, code?.workspaceId) && kept ? cachedKeptFiles(kept.files) : loaded;
  if (agentPlan && text && ws?.toolEnabled("plans")) {
    return {
      ref: { folder: "", path: text },
      title: "Open Plans for this chat",
      open: () => ws.openTool("plans"),
    };
  }
  const ref = candidate && code && text && files ? resolveFileRef(text, fileLookup(files), code.locate) : null;
  if (!ref || !code) return null;
  const where = ref.start ? (ref.end ? `, lines ${ref.start}–${ref.end}` : `, line ${ref.start}`) : "";
  return {
    ref,
    title: `Open ${ref.folder}/${ref.path}${where}`,
    open: () => code.openFile(ref.folder, ref.path, ref.start ? { line: ref.start, ...(ref.end ? { endLine: ref.end } : {}) } : undefined),
  };
}

/**
 * Inline code in assistant prose that names a project file becomes a link to it (decision 19): the file
 * glyph inside the same mono chip, `link` colour on hover only; `path:12` / `path:12-20` selects the lines.
 * Resolution uses the file index of Filter files, loaded lazily (the first path-like code asks for it) and
 * never blocking: until it is in, or when nothing matches, the code stays plain.
 */
export const InlineCode = memo(function InlineCode({ children }: { children?: ReactNode }) {
  const text = typeof children === "string" ? children : Array.isArray(children) && children.every((c) => typeof c === "string") ? children.join("") : null;
  const hit = useFileRef(text);
  if (!hit) return <code>{children}</code>;
  return (
    // Inline, not a <button>: an atomic inline never breaks and pulled the "(" before it onto the chip's line.
    <InlineButton data-file-link="" data-warm="tool:files" className="octo-file-link" title={hit.title} onPress={hit.open}>
      <code>
        <Glyph icon={fileIcon(hit.ref.path)} size={14} />
        {text}
      </code>
    </InlineButton>
  );
});

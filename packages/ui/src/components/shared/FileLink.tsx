import { memo, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { fileLookup, looksLikePath, resolveFileRef, type FileRef } from "../../lib/fileLinks";
import { isAgentPlanPath } from "../../lib/planTitle";
import { useOptionalFileIndexStore } from "../../state/code";
import { useOptionalWorkspaceActions } from "../../state/workspace/WorkspaceProvider";
import { fileIcon } from "../primitives/fileIcons";
import { Glyph } from "../primitives/Glyph";
import { InlineButton } from "../primitives/InlineButton";

const NOOP_UNSUB = () => undefined;
const NOOP_SUBSCRIBE = () => NOOP_UNSUB;

/**
 * Resolves a path-like string against the project's lazily loaded file index (decision 19).
 * Returns its resolved target, tooltip, and opener, or null until the index loads / when nothing matches.
 */
export function useFileRef(text: string | null): { ref: FileRef; title: string; open(): void } | null {
  const store = useOptionalFileIndexStore();
  const ws = useOptionalWorkspaceActions();
  const agentPlan = text !== null && isAgentPlanPath(text);
  const candidate = text !== null && !agentPlan && looksLikePath(text);
  const idx = useSyncExternalStore(candidate && store ? store.subscribe : NOOP_SUBSCRIBE, () => (candidate && store ? store.get() : null));
  const status = idx?.status;
  const indexFiles = idx?.indexFiles;
  useEffect(() => {
    if (candidate && status === "idle") indexFiles?.();
  }, [candidate, status, indexFiles]);
  if (agentPlan && text && ws?.toolEnabled("plans")) {
    return {
      ref: { folder: "", path: text },
      title: "Open Plans for this chat",
      open: () => ws.openTool("plans"),
    };
  }
  const ref = candidate && idx && text ? resolveFileRef(text, fileLookup(idx.files), idx.locate) : null;
  if (!ref || !idx) return null;
  const where = ref.start ? (ref.end ? `, lines ${ref.start}–${ref.end}` : `, line ${ref.start}`) : "";
  return {
    ref,
    title: `Open ${ref.folder}/${ref.path}${where}`,
    open: () => idx.openFile(ref.folder, ref.path, ref.start ? { line: ref.start, ...(ref.end ? { endLine: ref.end } : {}) } : undefined),
  };
}

const PathCodeLink = memo(function PathCodeLink({ text, children }: { text: string; children?: ReactNode }) {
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

/**
 * Inline code in assistant prose that names a project file becomes a link to it (decision 19): the file
 * glyph inside the same mono chip, `link` colour on hover only; `path:12` / `path:12-20` selects the lines.
 * Resolution uses the file index of Filter files, loaded lazily (the first path-like code asks for it) and
 * never blocking: until it is in, or when nothing matches, the code stays plain.
 * Non-path code short-circuits before mounting `PathCodeLink` so plain code spans subscribe to zero contexts.
 */
export const InlineCode = memo(function InlineCode({ children }: { children?: ReactNode }) {
  const text = typeof children === "string" ? children : Array.isArray(children) && children.every((c) => typeof c === "string") ? children.join("") : null;
  if (text === null || (!isAgentPlanPath(text) && !looksLikePath(text))) {
    return <code>{children}</code>;
  }
  return <PathCodeLink text={text}>{children}</PathCodeLink>;
});

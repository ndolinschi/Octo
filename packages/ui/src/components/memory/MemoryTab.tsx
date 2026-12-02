import { useProject } from "../../state/project";
import { toolTab } from "../../state/workspace/layout";
import { isString, slot } from "../../state/workspace/tabMemory";
import { useWorkspace } from "../../state/workspace/WorkspaceProvider";
import { useOptionalCode } from "../../state/code";
import { useNav } from "../../state/nav";
import { resolveFolder } from "../../lib/files";
import { MemoryPanel } from "./MemoryPanel";

const NOTES_TAB = toolTab("notes");
const PENDING_NOTE = slot("pending-note", isString);

/** The dock's Memory tab: the panel with what only the dock can do (open a file in the editor, jump to a request in the chat, open Notes). */
export function MemoryTab() {
  const { projectId } = useProject();
  const ws = useWorkspace();
  const code = useOptionalCode();
  const nav = useNav();
  return (
    <MemoryPanel
      onOpenFile={(path) => {
        const folder = code ? resolveFolder(code.folders, undefined) : null;
        if (code && folder) code.openFile(folder, path);
      }}
      onOpenMessage={(messageId) => {
        ws.focusChat();
        nav.requestTurn({ projectId, messageId });
      }}
      onOpenNote={(noteId) => {
        ws.memory.set(NOTES_TAB, PENDING_NOTE, noteId);
        window.dispatchEvent(new CustomEvent("octo:open-note", { detail: { projectId, noteId } }));
        ws.openTool("notes");
      }}
    />
  );
}

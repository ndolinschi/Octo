import { useRef, useState, type KeyboardEvent } from "react";
import { useQuietOpen } from "../../lib/quietFocus";
import { useHistoryLayer } from "../../lib/historyLayer";
import { usePhone } from "../../lib/phone";
import type { HitTarget } from "../../lib/memory/search";
import { useAppBridge } from "../../state/app";
import { Panel } from "../primitives/Panel";
import { SearchField } from "../primitives/SearchField";
import { ViewTabs } from "../primitives/ViewTabs";
import { FilesView } from "./FilesView";
import { PaneEmpty } from "./parts";
import { KnowledgeView, type KnowledgeFocus } from "./KnowledgeView";
import { SearchResults } from "./SearchResults";
import { SessionsView } from "./SessionsView";
import { useMemorySearch } from "./useMemorySearch";
import { useMemoryFiles, useTasks } from "./useMemory";
import { PanelPurpose } from "../shared/PanelPurpose";

export type MemoryTab = "sessions" | "knowledge" | "files";

const TABS: readonly { id: MemoryTab; label: string }[] = [
  { id: "sessions", label: "Sessions" },
  { id: "knowledge", label: "Knowledge" },
  { id: "files", label: "Files" },
];

/**
 * What the orchestrator remembers about a project (decision 93): one search field above three views, Sessions (what was
 * asked and answered), Knowledge (what is remembered, and the tasks) and Files. While the field has text its results
 * replace the views, grouped by kind; Esc clears it. It fills the space it is given and sizes itself by container width:
 * list and detail side by side from 640 px, one column below, where rows open in place. Hosts pass `onOpenMessage` (a
 * request in the chat), `onOpenFile` (a project file) and `onOpenNote`; without them those links are plain text or absent.
 */
export function MemoryView(props: {
  projectId: string;
  onOpenMessage?: ((messageId: number) => void) | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
  onOpenNote?: ((noteId: string) => void) | undefined;
  initialView?: MemoryTab;
}) {
  const bridge = useAppBridge();
  const { projectId, onOpenMessage, onOpenFile, onOpenNote } = props;
  const [view, setView] = useState<MemoryTab>(props.initialView ?? "sessions");
  const [query, setQuery] = useState("");
  const [session, setSession] = useState<{ id: string | null; exchange: string | null }>({ id: null, exchange: null });
  const [focus, setFocus] = useState<KnowledgeFocus & { nonce: number }>({ task: null, fact: null, nonce: 0 });
  const [file, setFile] = useState<string | null>(null);
  const tasks = useTasks(projectId, view === "knowledge");
  const files = useMemoryFiles(projectId, view === "files");
  const search = useMemorySearch(projectId, query);
  const field = useRef<HTMLInputElement>(null);
  // B4.3: focus the dock moves here on opening draws no ring until the first key or press.
  const quiet = useRef<HTMLDivElement>(null);
  useQuietOpen(quiet);
  const searching = query.trim() !== "";
  // A1.3 (polish pass F3): on a phone a session or a memory file open over its list is a history entry, so the system Back
  // returns to the list.
  const phone = usePhone();
  useHistoryLayer(phone && !searching && view === "sessions" && session.id !== null, (navigated) => {
    if (!navigated) setSession({ id: null, exchange: null });
  });
  useHistoryLayer(phone && !searching && view === "files" && file !== null, (navigated) => {
    if (!navigated) setFile(null);
  });

  if (!bridge.listTasks && !bridge.listMemory && !bridge.listMemorySessions) {
    return (
      <Panel name="memory" title="Memory" lead={<PanelPurpose tool="memory" />}>
        <PaneEmpty title="This version of Octo's local service has no memory">Update it to see sessions, what is remembered and memory files here.</PaneEmpty>
      </Panel>
    );
  }

  const open = (t: HitTarget) => {
    setQuery("");
    if (t.to === "task") {
      setFocus((f) => ({ task: t.factId ? null : t.taskId, fact: t.factId ? `${t.taskId}/${t.factId}` : null, nonce: f.nonce + 1 }));
      setView("knowledge");
    } else if (t.to === "file") {
      setFile(t.path);
      setView("files");
    } else if (t.to === "session") {
      setSession({ id: t.sessionId, exchange: t.exchangeId });
      setView("sessions");
    } else if (t.to === "message") onOpenMessage?.(t.messageId);
    else onOpenNote?.(t.noteId);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      field.current?.focus();
      field.current?.select();
    }
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- Ctrl/Cmd+F while the tab has focus goes to its search field (decision 93 b)
    <div ref={quiet} className="h-full min-h-0" data-memory onKeyDown={onKeyDown}>
      <Panel
        name="memory"
        title="Memory"
        lead={<PanelPurpose tool="memory" />}
        actions={
          <div className="w-72 max-w-[calc(100vw-88px)] max-sm:w-52">
            <SearchField
              ref={field}
              label="Search memory"
              placeholder="Search memory…"
              size="sm"
              shortcut={typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘F" : "Ctrl+F"}
              value={query}
              onChange={setQuery}
              className="w-full"
            />
          </div>
        }
        views={
          <ViewTabs<MemoryTab>
            label="Memory"
            options={TABS}
            value={view}
            onChange={(next) => {
              setQuery("");
              setView(next);
            }}
          />
        }
      >
        <div className="flex h-full min-h-0 flex-col">
          <div className="min-h-0 flex-1">
            {searching ? (
              <SearchResults state={search} query={query} canOpenMessage={onOpenMessage !== undefined} onOpen={open} />
            ) : (
              <div className="h-full min-h-0">
                {view === "sessions" && (
                  <SessionsView
                    projectId={projectId}
                    selected={session.id}
                    focusExchange={session.exchange}
                    onSelect={(id) => setSession({ id, exchange: null })}
                    onOpenMessage={onOpenMessage}
                  />
                )}
                {view === "knowledge" && (
                  <KnowledgeView
                    key={focus.nonce}
                    load={tasks.load}
                    reload={tasks.reload}
                    focus={focus}
                    onOpenMessage={onOpenMessage}
                    onOpenFile={onOpenFile}
                  />
                )}
                {view === "files" && <FilesView projectId={projectId} load={files.load} reload={files.reload} selected={file} onSelect={setFile} />}
              </div>
            )}
          </div>
        </div>
      </Panel>
    </div>
  );
}

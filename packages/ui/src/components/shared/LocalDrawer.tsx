import type { CacheStats, LocalScratchNote, OfflineQueuedPrompt } from "@octo/agent-client/offline";
import { Database, Send, StickyNote, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { usePhone } from "../../lib/phone";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Segmented } from "../primitives/Segmented";
import { Select } from "../primitives/Select";
import { TextArea, TextField } from "../primitives/TextField";

export type LocalDrawerProps = {
  open: boolean;
  onClose(): void;
  deviceLabel?: string | undefined;
  notes: LocalScratchNote[];
  queue: OfflineQueuedPrompt[];
  activeHostId?: string | undefined;
  activeHostName?: string | undefined;
  onlineProjects: { id: string; name: string }[];
  cacheStats?: CacheStats | null | undefined;
  onClearCache?: (() => Promise<void>) | undefined;
  onSaveNote(input: { id?: string | undefined; title: string; body: string }): Promise<void>;
  onDeleteNote(id: string): Promise<void>;
  onEnqueuePrompt(input: { hostId: string; projectId: string; text: string }): Promise<void>;
  onRemovePrompt(id: string): Promise<void>;
  onFlushQueue?: (() => Promise<void>) | undefined;
};

function formatCacheMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Shared local scratchpad notes and offline prompt queue drawer (reused by both native iPadOS/iOS and mobile web).
 * Uses Octo's theme tokens (`bg-overlay`, `bg-panel`, `bg-raised`, `text-fg*`, `border-line`) and touch-sized primitives.
 */
export function LocalDrawer({
  open,
  onClose,
  deviceLabel = "On this device",
  notes,
  queue,
  activeHostId,
  activeHostName,
  onlineProjects,
  cacheStats,
  onClearCache,
  onSaveNote,
  onDeleteNote,
  onEnqueuePrompt,
  onRemovePrompt,
  onFlushQueue,
}: LocalDrawerProps) {
  const phone = usePhone();
  const [tab, setTab] = useState<"notes" | "queue">("notes");
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [promptText, setPromptText] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const resolvedProjectId = projectId || (onlineProjects[0]?.id ?? "");

  if (!open) return null;

  const startEdit = (n: LocalScratchNote) => {
    setEditingId(n.id);
    setTitle(n.title);
    setBody(n.body);
  };

  const resetNoteForm = () => {
    setEditingId(undefined);
    setTitle("");
    setBody("");
  };

  const saveNote = async () => {
    if (!title.trim() && !body.trim()) return;
    setBusy(true);
    try {
      await onSaveNote({ id: editingId, title: title.trim() || "Scratch note", body });
      resetNoteForm();
    } finally {
      setBusy(false);
    }
  };

  const queuePrompt = async () => {
    const pid = resolvedProjectId.trim();
    const txt = promptText.trim();
    if (!activeHostId || !pid || !txt) return;
    setBusy(true);
    try {
      await onEnqueuePrompt({ hostId: activeHostId, projectId: pid, text: txt });
      setPromptText("");
    } finally {
      setBusy(false);
    }
  };

  const clearCache = async () => {
    if (!onClearCache) return;
    setBusy(true);
    try {
      await onClearCache();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={cn("fixed inset-0 z-50 flex", phone ? "items-end" : "justify-end")}>
      <div className="octo-scrim fixed inset-0 bg-scrim" onClick={onClose} aria-hidden />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`${deviceLabel} scratchpad and offline queue`}
        className={cn(
          "relative z-10 flex flex-col border-line bg-overlay text-fg shadow-pop",
          phone ? "max-h-[88dvh] w-full rounded-t-xl border-t" : "h-full w-full max-w-[440px] border-l",
        )}
        style={{
          paddingTop: phone ? undefined : "var(--octo-safe-top, 0px)",
          paddingBottom: "calc(var(--octo-kb, 0px) + var(--octo-safe-bottom, 0px))",
          paddingRight: phone ? undefined : "var(--octo-safe-right, 0px)",
        }}
      >
        <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <StickyNote className="size-4 shrink-0 text-fg-2" aria-hidden />
            <div className="min-w-0">
              <h2 className="truncate text-heading text-fg">{deviceLabel}</h2>
              <p className="text-xs text-fg-3">Stored durably on this device even when offline.</p>
            </div>
          </div>
          <IconButton icon={X} label="Close" size={phone ? "lg" : "sm"} onClick={onClose} />
        </div>

        <div className="border-b border-line px-4 py-2">
          <Segmented
            label="Local drawer section"
            size="sm"
            options={[
              { id: "notes", label: `Notes (${notes.length})` },
              { id: "queue", label: `Queued (${queue.length})` },
            ]}
            value={tab}
            onChange={(next) => setTab(next)}
          />
        </div>

        <div className="flex-1 overflow-y-auto overscroll-contain p-4">
          {tab === "notes" ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2 rounded-lg border border-line bg-raised p-3">
                <TextField type="text" size={phone ? "lg" : "md"} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Note title…" />
                <TextArea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Jot down ideas, commands, or reminders without connecting to a laptop…"
                  rows={4}
                />
                <div className="flex justify-end gap-2">
                  {editingId && (
                    <Button variant="quiet" size={phone ? "lg" : "sm"} onClick={resetNoteForm}>
                      Cancel edit
                    </Button>
                  )}
                  <Button variant="primary" size={phone ? "lg" : "sm"} disabled={busy || (!title.trim() && !body.trim())} onClick={() => void saveNote()}>
                    {editingId ? "Update note" : "Save note"}
                  </Button>
                </div>
              </div>

              {notes.length === 0 ? (
                <p className="text-center text-xs text-fg-3">No local notes yet.</p>
              ) : (
                <div className="flex flex-col gap-2">
                  {notes.map((n) => (
                    <div key={n.id} className="overflow-hidden rounded-lg border border-line bg-panel [--row-surface:var(--octo-panel)]">
                      <ListRow
                        size={phone ? "lg" : "md"}
                        title={n.title}
                        description={n.body}
                        selected={editingId === n.id}
                        trailingShown
                        onClick={() => startEdit(n)}
                        trailing={
                          <IconButton
                            icon={Trash2}
                            label={`Delete ${n.title}`}
                            size={phone ? "lg" : "xs"}
                            onClick={() => void onDeleteNote(n.id)}
                            className="text-fg-3 hover:text-err"
                          />
                        }
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {activeHostId ? (
                <div className="flex flex-col gap-2 rounded-lg border border-line bg-raised p-3">
                  <p className="text-xs text-fg-3">Queue a prompt for {activeHostName ?? "your laptop"}. Sent automatically when back online.</p>
                  {onlineProjects.length > 0 ? (
                    <Select
                      label="Project"
                      size={phone ? "lg" : "md"}
                      value={resolvedProjectId}
                      onChange={setProjectId}
                      options={onlineProjects.map((p) => ({ value: p.id, label: p.name }))}
                    />
                  ) : (
                    <TextField
                      type="text"
                      size={phone ? "lg" : "md"}
                      value={resolvedProjectId}
                      onChange={(e) => setProjectId(e.target.value)}
                      placeholder="Project ID (e.g. proj_...)"
                    />
                  )}
                  <TextArea
                    value={promptText}
                    onChange={(e) => setPromptText(e.target.value)}
                    placeholder="Write a prompt to queue until your laptop reconnects…"
                    rows={3}
                  />
                  <div className="flex flex-wrap justify-end gap-2">
                    {onFlushQueue && queue.length > 0 && (
                      <Button variant="secondary" size={phone ? "lg" : "sm"} disabled={busy} onClick={() => void onFlushQueue()}>
                        Send queued now
                      </Button>
                    )}
                    <Button
                      variant="primary"
                      size={phone ? "lg" : "sm"}
                      icon={Send}
                      disabled={busy || !promptText.trim() || !resolvedProjectId.trim()}
                      onClick={() => void queuePrompt()}
                    >
                      Queue prompt
                    </Button>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-fg-3">Pair a laptop first to queue prompts for its projects.</p>
              )}

              {queue.length === 0 ? (
                <p className="text-center text-xs text-fg-3">Offline queue is empty.</p>
              ) : (
                <div className="flex flex-col gap-2">
                  {queue.map((q) => (
                    <div key={q.id} className="rounded-lg border border-line bg-panel p-3">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-mono text-xs text-fg-3">
                            {q.projectId} · {q.status}
                          </span>
                          <p className="mt-1 text-sm whitespace-pre-wrap text-fg">{q.text}</p>
                          {q.error && <p className="mt-1 text-xs text-err">{q.error}</p>}
                        </div>
                        <IconButton
                          icon={Trash2}
                          label="Remove queued prompt"
                          size={phone ? "lg" : "xs"}
                          onClick={() => void onRemovePrompt(q.id)}
                          className="shrink-0 text-fg-3 hover:text-err"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {cacheStats && (
          <div className="flex items-center justify-between gap-2 border-t border-line px-4 py-2 text-xs text-fg-3">
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <Database className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">
                Offline cache: {cacheStats.entryCount} items ({formatCacheMb(cacheStats.totalBytes)})
              </span>
            </span>
            {onClearCache && cacheStats.entryCount > 0 && (
              <Button variant="quiet" size="xs" disabled={busy} onClick={() => void clearCache()}>
                Clear cache
              </Button>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}

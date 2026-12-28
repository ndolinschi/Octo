import { Check } from "lucide-react";
import { PanelBody, PanelEmpty } from "../primitives/Panel";
import { useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import type { FileChangeSummary, TurnChanges } from "@octo/agent-client";
import { cn } from "../../lib/cn";
import { useLatest, useMediaQuery } from "../../lib/hooks";
import { useHistoryLayer } from "../../lib/historyLayer";
import { usePhone } from "../../lib/phone";
import { deviceMayWorkspace } from "../../lib/remoteDevice";
import { DIFF_SPLIT_MIN, diffLayout, earlierRequestLabel, filesChanged, neighbours, rowKey, splitPath } from "../../lib/v7/changes";
import { numberCodec, PREFS, usePersistentState } from "../../lib/storage";
import { useHost } from "../../state/host";
import { keepAllFiles, keptChangesSnapshot, subscribeKeptChanges, toggleFileKept } from "../../state/keptChanges";
import { useOptionalProject } from "../../state/project";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { SidebarResizeHandle } from "../primitives/ResizeHandle";
import { SkeletonList } from "../primitives/Skeleton";
import { FloatRoom, FloatRoomContext } from "../primitives/floatRoom";
import { Presence } from "../primitives/Presence";
import type { DiffMonaco } from "./DiffEditor";
import { DiffPanel } from "./DiffPanel";
import { TurnFiles } from "./TurnFiles";
import { useChanges, type ChangesApi, type FocusFile, type Selection } from "./useChanges";
import { useWidth } from "../../lib/useWidth";

/** Below this pane width the list and the diff take turns (the list first, Back returns to it). */
const TWO_COLUMNS_MIN = 720;
const LIST_MIN = 180;
const LIST_MAX = 560;
const LIST_DEFAULT = 280;
const DIFF_MIN_PX = 360;
const LIST_WIDTH_CODEC = numberCodec(LIST_MIN, LIST_MAX, LIST_DEFAULT);

export type ChangesViewProps = {
  api: ChangesApi;
  theme: import("../../lib/theme").Theme;
  /** The files feature's Monaco loader (the dock passes it; Monaco is a value only there). */
  loadMonaco(): Promise<DiffMonaco>;
  /** Bump on `change.recorded` to reload the list. */
  refreshKey?: number;
  /** Show one turn only (the transcript's "Review"); null or absent: every turn, newest first. */
  focusTurn?: number | null;
  /** One file of the focused turn to select and show ("Open diff"); `seq` distinguishes a repeated request. */
  focusFile?: FocusFile | null;
  /** The filter bar's "Show all" (shown while `focusTurn` is set). */
  onShowAll?(): void;
  /** True when the hosting Panel renders the single-request status and "Show all" action in its own header bar. */
  hideFocusBar?: boolean;
  /** Optional purpose button rendered inline in the 40px list header when the host omits a separate top bar. */
  purpose?: ReactNode;
  /** Renders the floating composer inside the active diff/list column; `onHeight` reports the room it takes. Supplied by the dock. */
  floatingComposer?: ((onHeight: (px: number) => void, rest: boolean) => ReactNode) | undefined;
  /** The request that started a turn (its first words); default "Earlier request" with the time of its first change. */
  turnLabel?(turn: TurnChanges): string;
  /** Decision 47: a line comment goes to the composer's pending comments. */
  onAddComment?(comment: { folder: string; path: string; start: number; end: number; text: string }): void;
  /** Lines of a file that already carry a pending comment. */
  commentsFor?(folder: string, path: string): readonly { start: number; end: number }[];
  onOpenFile?(folder: string, path: string, line?: number): void;
};

type Confirm = { kind: "file"; selection: Selection } | { kind: "turn"; turn: TurnChanges } | null;

const NONE: readonly { start: number; end: number }[] = [];

/** The changes view (v7 §1, decision 47): per-turn file lists beside a diff, revert with a confirm, line comments. */
export function ChangesView(props: ChangesViewProps) {
  const box = useRef<HTMLDivElement>(null);
  const listCol = useRef<HTMLDivElement>(null);
  const outerFloatRoom = useContext(FloatRoomContext);
  const [floatHeight, setFloatHeight] = useState(0);
  // FloatingComposer sits bottom-4 (16px) off the edge; reserve its full reach plus 12px clearance above it.
  const floatRoom = props.floatingComposer ? (floatHeight > 0 ? floatHeight + 16 + 12 : 0) : outerFloatRoom;
  const floatingNode = props.floatingComposer ? props.floatingComposer(setFloatHeight, true) : null;
  const width = useWidth(box);
  const wideWindow = useMediaQuery(`(min-width: ${DIFF_SPLIT_MIN}px)`);
  const projectId = useOptionalProject()?.projectId ?? "default";
  // Revert is a workspace route (rules.go); Keep is only a mark stored on this device, so it stays.
  const canRevert = deviceMayWorkspace(useHost().remoteDevice);
  const kept = useSyncExternalStore(subscribeKeptChanges, () => keptChangesSnapshot(projectId));
  const c = useChanges(props.api, props.refreshKey ?? 0, props.focusTurn ?? null, props.focusFile ?? null);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [showDiff, setShowDiff] = useState(props.focusFile != null);
  // A new "Open diff" request on a narrow pane shows the diff (adjusting state during render, not in an effect).
  const [seenSeq, setSeenSeq] = useState(props.focusFile?.seq ?? 0);
  if ((props.focusFile?.seq ?? 0) !== seenSeq) {
    setSeenSeq(props.focusFile?.seq ?? 0);
    if (props.focusFile) setShowDiff(true);
  }
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [turnBusy, setTurnBusy] = useState<number | null>(null);
  const two = width === null || width >= TWO_COLUMNS_MIN;
  const [storedListWidth, setListWidth] = usePersistentState(PREFS.changesFilesWidth, LIST_WIDTH_CODEC);
  const maxListWidth = width !== null ? Math.max(LIST_MIN, Math.min(LIST_MAX, width - DIFF_MIN_PX)) : LIST_MAX;
  const listWidth = Math.max(LIST_MIN, Math.min(maxListWidth, storedListWidth));
  const layout = diffLayout(wideWindow ? DIFF_SPLIT_MIN : 0, two && width !== null ? width - listWidth : 0);
  const [mountNow] = useState(() => Date.now());
  const label = props.turnLabel ?? ((turn: TurnChanges) => earlierRequestLabel(turn, mountNow));

  const index = c.selected ? c.all.findIndex((s) => s.turnId === c.selected?.turnId && s.file === c.selected.file) : -1;
  const near = neighbours(c.all, index);
  // A1.3: on the phone the diff is a layer over the list, so the system Back returns to the list.
  const phone = usePhone();
  useHistoryLayer(phone && !two && showDiff && c.selected !== null, (navigated) => {
    if (!navigated) setShowDiff(false);
  });
  const cSelect = c.select;
  const selectTurnFile = useCallback(
    (file: FileChangeSummary, turnId?: number) => {
      if (turnId === undefined) return;
      cSelect({ turnId, file });
      setShowDiff(true);
    },
    [cSelect],
  );
  const revertTurnAction = useCallback((turn?: TurnChanges) => {
    if (turn) setConfirm({ kind: "turn", turn });
  }, []);
  const sel = c.selected;
  const commentsFor = props.commentsFor;
  const commented = useMemo(() => (sel && commentsFor ? commentsFor(sel.file.folder, sel.file.path) : NONE), [sel, commentsFor]);
  const allKeys = useMemo(() => c.all.map((s) => rowKey(s.turnId, s.file)), [c.all]);
  const keptCount = useMemo(() => allKeys.filter((k) => kept.has(k)).length, [allKeys, kept]);
  const selKey = sel ? rowKey(sel.turnId, sel.file) : null;
  const selKept = selKey !== null && kept.has(selKey);

  const nearRef = useLatest(near);
  const keptRef = useLatest(kept);
  const selRef = useLatest(sel);
  const onOpenFileRef = useLatest(props.onOpenFile);
  const onAddCommentRef = useLatest(props.onAddComment);

  const toggleCurrentKept = useCallback(() => {
    if (!selKey) return;
    const nowKept = toggleFileKept(projectId, selKey);
    // Keeping a file advances to the next unkept file so reviewing a multi-file turn is one click/keystroke per file.
    const next = nearRef.current.next;
    if (nowKept && next && !keptRef.current.has(rowKey(next.turnId, next.file))) {
      cSelect(next);
    }
  }, [selKey, projectId, nearRef, keptRef, cSelect]);
  const hideDiff = useCallback(() => setShowDiff(false), []);
  const selectPrev = useCallback(() => {
    if (nearRef.current.prev) cSelect(nearRef.current.prev);
  }, [nearRef, cSelect]);
  const selectNext = useCallback(() => {
    if (nearRef.current.next) cSelect(nearRef.current.next);
  }, [nearRef, cSelect]);
  const toggleWhitespace = useCallback(() => setIgnoreWhitespace((x) => !x), []);
  const revertCurrent = useCallback(() => {
    if (selRef.current) setConfirm({ kind: "file", selection: selRef.current });
  }, [selRef]);
  const openCurrentFile = useCallback(
    (line?: number) => {
      const s = selRef.current;
      if (s) onOpenFileRef.current?.(s.file.folder, s.file.path, line);
    },
    [selRef, onOpenFileRef],
  );
  const addCurrentComment = useCallback(
    (x: { path: string; start: number; end: number; text: string }) => {
      const s = selRef.current;
      if (s) onAddCommentRef.current?.({ folder: s.file.folder, ...x });
    },
    [selRef, onAddCommentRef],
  );

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || !e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "]" && near.next) {
      e.preventDefault();
      c.select(near.next);
    } else if (e.key === "[" && near.prev) {
      e.preventDefault();
      c.select(near.prev);
    }
  };

  const runConfirm = async () => {
    const what = confirm;
    setConfirm(null);
    if (!what) return;
    if (what.kind === "file") await c.revertFile(what.selection.turnId, what.selection.file);
    else {
      setTurnBusy(what.turn.turn_id);
      await c.revertTurn(what.turn);
      setTurnBusy(null);
    }
  };

  let body;
  if (c.turns.status === "loading")
    body = (
      <PanelBody>
        <SkeletonList count={6} size="md" shimmer />
      </PanelBody>
    );
  else if (c.turns.status === "error")
    body = (
      <Empty title="The changes did not load" text={`${c.turns.message}.`}>
        <Button size="sm" variant="secondary" onClick={c.reload}>
          Retry
        </Button>
      </Empty>
    );
  else if (!c.turns.turns.length)
    body = (
      <Empty
        title="No changes yet"
        text={`Files the agents write, create or delete show here, one list per request, ready to review${canRevert ? " or revert" : ""}.`}
      />
    );

  const list =
    c.turns.status === "ready" &&
    c.turns.turns.map((t) => (
      <TurnFiles
        key={t.turn_id}
        turn={t}
        label={label(t)}
        selectedKey={two || showDiff ? c.selectedKey : null}
        rows={c.rows}
        kept={kept}
        reverting={turnBusy === t.turn_id}
        onSelect={selectTurnFile}
        {...(canRevert ? { onRevertTurn: revertTurnAction } : {})}
      />
    ));

  const hasOwnHeader = props.purpose !== undefined;
  const showPurpose = hasOwnHeader && !phone;
  // When the host omits a separate top bar (no active turn focus), fold (i), kept count, and Keep all into one 40px
  // header bar aligned with DiffPanel's 40px bar across the split divider.
  const listHeader = hasOwnHeader && (
    <header data-panel-header className="flex h-ctl-lg shrink-0 items-center gap-1 px-pane shadow-[inset_0_-1px_0_var(--octo-line)]">
      {showPurpose && (
        <div data-panel-lead className="flex min-w-0 items-center gap-1">
          {props.purpose}
        </div>
      )}
      {allKeys.length > 0 && (
        <span className={cn("min-w-0 flex-1 truncate text-xs text-fg-3 tabular-nums", showPurpose ? "px-1" : "px-2")}>
          {keptCount}/{allKeys.length} kept
        </span>
      )}
      {allKeys.length > 0 && keptCount < allKeys.length && (
        <div data-panel-actions className="ml-auto flex shrink-0 items-center gap-1">
          <Button variant="quiet" size="sm" icon={Check} onClick={() => keepAllFiles(projectId, allKeys)}>
            Keep all
          </Button>
        </div>
      )}
    </header>
  );

  const reviewHeader = !hasOwnHeader && allKeys.length > 0 && (
    <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-fg-3">
      <span className="tabular-nums">
        {keptCount}/{allKeys.length} kept
      </span>
      {keptCount < allKeys.length && (
        <Button variant="quiet" size="xs" icon={Check} onClick={() => keepAllFiles(projectId, allKeys)}>
          Keep all
        </Button>
      )}
    </div>
  );

  const diff = sel && (
    <DiffPanel
      selection={sel}
      diff={c.diff}
      row={c.rows[rowKey(sel.turnId, sel.file)]}
      layout={layout}
      ignoreWhitespace={ignoreWhitespace}
      flash={c.flash}
      theme={props.theme}
      loadMonaco={props.loadMonaco}
      commented={commented}
      kept={selKept}
      onToggleKept={toggleCurrentKept}
      {...(two ? {} : { onBack: hideDiff })}
      onPrev={near.prev ? selectPrev : null}
      onNext={near.next ? selectNext : null}
      onToggleWhitespace={toggleWhitespace}
      {...(canRevert ? { onRevert: revertCurrent } : {})}
      onRetry={c.retryDiff}
      {...(props.onOpenFile ? { onOpenFile: openCurrentFile } : {})}
      {...(props.onAddComment ? { onAddComment: addCurrentComment } : {})}
    />
  );

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-panel" data-v7-changes onKeyDown={onKeyDown}>
      {!props.hideFocusBar && props.focusTurn != null && props.onShowAll && (
        <div className="flex h-ctl-lg shrink-0 items-center gap-2 border-b border-line pr-pane pl-4 text-sm text-fg-2">
          <span className="min-w-0 flex-1 truncate">Showing one request</span>
          <Button variant="quiet" size="sm" onClick={props.onShowAll}>
            Show all
          </Button>
        </div>
      )}
      <div ref={box} className="flex min-h-0 min-w-0 flex-1">
        {body ? (
          // A flex column, so an empty or failed load is the frame's one centred empty state (P1, B4).
          <div className="relative flex min-h-0 flex-1 flex-col">
            <FloatRoomContext.Provider value={floatRoom}>{body}</FloatRoomContext.Provider>
            {floatingNode}
          </div>
        ) : two ? (
          <>
            <div ref={listCol} style={{ width: listWidth }} className="relative flex shrink-0 flex-col border-r border-line">
              {listHeader}
              <FloatRoomContext.Provider value={props.floatingComposer ? 0 : outerFloatRoom}>
                <nav
                  aria-label="Changed files"
                  {...(!props.floatingComposer && outerFloatRoom > 0 ? { style: { scrollPaddingBottom: outerFloatRoom } } : {})}
                  className="@container/list flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-pane pt-1 pb-4"
                >
                  {reviewHeader}
                  {list}
                  <FloatRoom />
                </nav>
              </FloatRoomContext.Provider>
              <SidebarResizeHandle
                target={listCol}
                edge="right"
                label="Resize changed files list"
                width={listWidth}
                min={LIST_MIN}
                max={maxListWidth}
                defaultWidth={LIST_DEFAULT}
                onCommit={setListWidth}
              />
            </div>
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
              <FloatRoomContext.Provider value={floatRoom}>{diff}</FloatRoomContext.Provider>
              {floatingNode}
            </div>
          </>
        ) : showDiff && diff ? (
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <FloatRoomContext.Provider value={floatRoom}>{diff}</FloatRoomContext.Provider>
            {floatingNode}
          </div>
        ) : (
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {listHeader}
            <FloatRoomContext.Provider value={floatRoom}>
              <nav
                aria-label="Changed files"
                {...(floatRoom > 0 ? { style: { scrollPaddingBottom: floatRoom } } : {})}
                className="@container/list flex min-h-0 min-w-0 flex-1 flex-col gap-2 overflow-y-auto px-pane pt-1 pb-4"
              >
                {reviewHeader}
                {list}
                <FloatRoom />
              </nav>
            </FloatRoomContext.Provider>
            {floatingNode}
          </div>
        )}
        <Presence show={confirm !== null}>
          {confirm && <RevertDialog confirm={confirm} onCancel={() => setConfirm(null)} onConfirm={() => void runConfirm()} />}
        </Presence>
      </div>
    </div>
  );
}

function RevertDialog({ confirm, onCancel, onConfirm }: { confirm: NonNullable<Confirm>; onCancel(): void; onConfirm(): void }) {
  const file = confirm.kind === "file" ? confirm.selection.file : null;
  const title = file
    ? `Revert ${splitPath(file.path).name}?`
    : `Revert ${filesChanged(confirm.kind === "turn" ? confirm.turn.files.length : 0).replace(" changed", "")}?`;
  const what =
    file?.kind === "created"
      ? "This deletes the file the agent created."
      : file?.kind === "deleted"
        ? "This restores the file the agent deleted."
        : file
          ? "This writes back the file's content from before this request."
          : "This writes back every file of this request as it was before it (created files are deleted, deleted ones restored).";
  return (
    <Dialog
      title={title}
      description={`${what} A file that changed again since is left alone and named.`}
      width="sm"
      onClose={onCancel}
      footer={
        <>
          <Button variant="quiet" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onConfirm}>
            Revert
          </Button>
        </>
      }
    >
      {null}
    </Dialog>
  );
}

function Empty({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <PanelEmpty title={title} {...(children ? { actions: <div className="flex flex-wrap items-center justify-center gap-2">{children}</div> } : {})}>
      {text}
    </PanelEmpty>
  );
}

import { MessageSquare } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Review, ReviewComment, ReviewFinding, ReviewGroup, ReviewThread } from "@octo/agent-client";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { useLatest } from "../../lib/hooks";
import type { ReviewCommandsKit } from "../../lib/commands/kit";
import type { ReviewApi } from "../../lib/review/api";
import { blockAt, changeBlocks, hunksToTexts, stepChange, type ChangeBlock } from "../../lib/review/changes";
import { groupFiles, navigableFiles, plural, readingOrder, sinceReview, stepFile } from "../../lib/review/files";
import type { ReviewKeyAction } from "../../lib/review/keys";
import { anchorProblem, commentWhere, fileCommentInput, generalCommentInput, lineCommentInput, linesOf, type Anchor } from "../../lib/review/position";
import { resolveReviewDiffLayout, type ReviewDiffPrefer } from "../../lib/review/diffLayout";
import { repliesByThread, stepThread, threadRows, threadsOfFile, unresolvedTotal, type ThreadRow } from "../../lib/review/threads";
import { choiceCodec, numberCodec, PREFS, usePersistentState } from "../../lib/storage";
import { Button } from "../primitives/Button";
import { Checkbox } from "../primitives/Checkbox";
import { EmptyState } from "../primitives/EmptyState";
import { Glyph } from "../primitives/Glyph";
import { Presence } from "../primitives/Presence";
import { SidebarResizeHandle } from "../primitives/ResizeHandle";
import { SkeletonList } from "../primitives/Skeleton";
import { CheckoutBanner, CheckoutMenu, checkoutItems, DirtyDialog } from "./Checkout";
import { Composer, type ComposerValue } from "./Composer";
import { DiffPane } from "./DiffPane";
import { FileList, FilePicker } from "./FileList";
import { Overview } from "./Overview";
import { Notice } from "./parts";
import { PendingPanel } from "./PendingPanel";
import { ReviewHeader } from "./ReviewHeader";
import type { DiffZone, Marked, RevealRequest, ReviewMonaco, ScrollRequest } from "./ReviewDiff";
import { SubmitSheet } from "./SubmitSheet";
import { ThreadCard, type ThreadActions } from "./ThreadCard";
import { ThreadList, ThreadsToggle } from "./ThreadList";
import { useCheckout } from "./useCheckout";
import { useCode } from "../../state/code";
import { useFileDiff, useReview, type ReviewData } from "./useReview";
import { useReviewActions } from "./useReviewActions";
import { useReviewKeys } from "./useReviewKeys";
import { useThreads } from "./useThreads";
import { useWidth } from "../../lib/useWidth";

/** Below this width the file list becomes a picker above the diff. */
const NARROW_BELOW = 760;
const FILES_WIDTH = 288;
const EMPTY_ZONES: readonly DiffZone[] = [];
const FILES_MIN = 180;
const FILES_MAX = 560;
const DIFF_MIN_PX = 360;
const FILES_WIDTH_CODEC = numberCodec(FILES_MIN, FILES_MAX, FILES_WIDTH);
const DIFF_LAYOUT_CODEC = choiceCodec<ReviewDiffPrefer>(["auto", "split", "unified"], "auto");
const HINT_MS = 5000;

type ComposerState = { kind: "line"; anchor: Anchor; suggest: boolean } | { kind: "file" } | { kind: "general" } | { kind: "edit"; comment: ReviewComment };

/** A review that is open: loads it, then shows it. */
export function ReviewView(props: {
  api: ReviewApi;
  reviewId: string;
  theme: import("../../lib/theme").Theme;
  commands: ReviewCommandsKit | null;
  loadMonaco(): Promise<ReviewMonaco>;
  onBack(): void;
}) {
  const { load, patch, retry, reload } = useReview(props.api, props.reviewId);
  if (load.status === "loading") return <ReviewSkeleton />;
  if (load.status === "error")
    return (
      <Notice
        tone="err"
        title="The review did not load"
        actions={
          <>
            <Button size="sm" variant="secondary" onClick={retry}>
              Retry
            </Button>
            <Button size="sm" variant="quiet" onClick={props.onBack}>
              Back to the list
            </Button>
          </>
        }
      >
        {load.message}.
      </Notice>
    );
  return <Ready {...props} data={load.data} patch={patch} reload={reload} />;
}

function Ready(props: {
  api: ReviewApi;
  reviewId: string;
  theme: import("../../lib/theme").Theme;
  commands: ReviewCommandsKit | null;
  loadMonaco(): Promise<ReviewMonaco>;
  onBack(): void;
  data: ReviewData;
  patch(fn: (d: ReviewData) => ReviewData): void;
  reload(): Promise<void>;
}) {
  const { api, reviewId, data } = props;
  const { review, comments, findings } = data;
  const root = useRef<HTMLDivElement>(null);
  const width = useWidth(root);
  const narrow = width !== null && width < NARROW_BELOW;
  const actions = useReviewActions(api, reviewId, props.patch, props.reload);
  const threads = useThreads(api, reviewId);
  const checkout = useCheckout(api, review);
  const code = useCode();
  const [now] = useState(() => Date.now());
  const threadList = useMemo<ReviewThread[]>(() => (threads.load.status === "ready" ? threads.load.data.threads : []), [threads.load]);
  const unresolved = threads.load.status === "ready" ? unresolvedTotal(threads.load.data.unresolved_by_path) : 0;
  const pendingReplies = useMemo(() => repliesByThread(comments), [comments]);

  const files = useMemo(() => readingOrder(data.files.files), [data.files.files]);
  const sections = useMemo(() => groupFiles(data.files.files), [data.files.files]);
  const newCommits = Boolean(review.last_submitted_head) && review.head_commit !== review.last_submitted_head;
  const [onlyNew, setOnlyNew] = useState(true);
  const filterSince = newCommits && onlyNew;
  const shownSections = useMemo(() => (filterSince ? groupFiles(sinceReview(files)) : sections), [filterSince, files, sections]);

  const [pick, setPick] = useState<string | null>(null);
  const [opened, setOpened] = useState<ReadonlySet<ReviewGroup>>(new Set());
  const nav = useMemo(() => navigableFiles(shownSections, opened, pick), [shownSections, opened, pick]);
  const pool = filterSince ? nav : files;
  const file = pool.find((f) => f.path === pick) ?? nav[0] ?? (filterSince ? null : (files[0] ?? null));
  const path = file?.path ?? null;

  const [overview, setOverview] = useState(false);
  const [pendingOpen, setPendingOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [composer, setComposer] = useState<{ n: number; state: ComposerState } | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // "Update" shows only when the code host has commits this review has not fetched (the list's `new_commits`).
  const [behind, setBehind] = useState(false);
  useEffect(() => {
    if (review.kind !== "github") return;
    let alive = true;
    api.listPullRequests({ folder: review.folder, per_page: 100 }).then(
      (l) => alive && setBehind(l.prs.some((p) => p.review?.id === review.id && p.review.new_commits)),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [api, review.id, review.folder, review.kind, review.head_commit]);
  const [explicitReveal, setReveal] = useState<RevealRequest | null>(null);
  const [cursor, setCursor] = useState<{ path: string | null; index: number | null }>({ path: null, index: null });
  const [edge, setEdge] = useState<{ at: "first" | "last"; n: number; focus: boolean } | null>(null);
  // The thread list (item 1, polish pass F3): folded open or not, the unfolded thread, a focus request from n / p, the
  // diff's scroll to a thread's line, and the reply drafts both copies of a thread share.
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [currentThread, setCurrentThread] = useState<string | null>(null);
  const [threadFocus, setThreadFocus] = useState(0);
  const [scrollTo, setScrollTo] = useState<ScrollRequest | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(new Map());
  const setDraft = useCallback((id: string, body: string | null) => {
    setDrafts((d) => {
      const next = new Map(d);
      if (body === null) next.delete(id);
      else next.set(id, body);
      return next;
    });
  }, []);
  // j / k pressed with focus in the diff: the change they land on takes focus back (the editor is rebuilt for another file).
  const keepFocus = useRef(false);
  const selection = useRef<Anchor | null>(null);
  const seq = useRef(0);

  const diffState = useFileDiff(
    api,
    reviewId,
    path,
    { context: expanded ? 1000 : 3, ignoreWhitespace, since: filterSince ? review.last_submitted_head : undefined },
    review.head_commit,
  );
  const diff = diffState.state.status === "ready" && diffState.state.diff.path === path ? diffState.state.diff : null;
  const hunks = useMemo(() => diff?.hunks ?? [], [diff]);
  const blocks = useMemo<ChangeBlock[]>(() => changeBlocks(hunks), [hunks]);
  const texts = useMemo(() => hunksToTexts(hunks), [hunks]);
  const after = texts.after;
  // After `j` / `k` ran off the end of a file, the next file opens on its first (or last) change: derived, no effect.
  const edgeIndex = edge && blocks.length ? (edge.at === "first" ? 0 : blocks.length - 1) : null;
  const edgeBlock = edgeIndex === null ? undefined : blocks[edgeIndex];
  const reveal = useMemo<RevealRequest | null>(
    () => (edge && edgeBlock ? { block: edgeBlock, n: edge.n, focus: edge.focus } : explicitReveal),
    [edge, edgeBlock, explicitReveal],
  );
  const index = edgeIndex ?? (cursor.path === path ? cursor.index : null);

  useEffect(() => {
    if (!hint) return;
    const t = window.setTimeout(() => setHint(null), HINT_MS);
    return () => window.clearTimeout(t);
  }, [hint]);

  const select = useCallback((p: string) => {
    setPick(p);
    setEdge(null);
    setCursor({ path: p, index: null });
    selection.current = null;
    setReveal(null);
    setComposer(null);
    setCurrentThread(null);
    setScrollTo(null);
  }, []);

  const goTo = useCallback(
    (i: number) => {
      const block = blocks[i];
      if (!block) return;
      setCursor({ path, index: i });
      setReveal({ block, n: ++seq.current, focus: keepFocus.current });
    },
    [blocks, path],
  );

  const stepFileBy = (dir: 1 | -1, landOn?: "first" | "last") => {
    const next = stepFile(nav, path, dir);
    if (!next) return setHint(dir === 1 ? "That was the last file." : "That was the first file.");
    select(next.path);
    if (landOn) setEdge({ at: landOn, n: ++seq.current, focus: keepFocus.current });
  };
  const stepChangeBy = (dir: 1 | -1) => {
    const s = stepChange(blocks.length, index, dir);
    if (s.kind === "in") return goTo(s.index);
    stepFileBy(s.dir, s.dir === 1 ? "first" : "last");
  };

  const startLine = (anchor: Anchor | null, suggest: boolean) => {
    const from = anchor ?? (index !== null && blocks[index] ? { side: blocks[index].side, start: blocks[index].line, end: blocks[index].end } : null);
    if (!from) return setHint("Select some lines, or press j to land on a change, then comment.");
    const problem = anchorProblem(hunks, from, suggest);
    if (problem) return setHint(problem);
    setComposer({ n: ++seq.current, state: { kind: "line", anchor: from, suggest } });
  };
  const toggleViewed = () => file && void actions.setViewed(file.path, !file.viewed);

  // The keys listen on the review itself: take focus when it opens, so they work without a first click.
  useEffect(() => root.current?.focus({ preventScroll: true }), []);
  // Item 2 (polish pass F3): j / k into another file rebuild the diff editor and focus falls to the page; until the change
  // takes it (or when the file has no text diff), the review's root holds it, so the keys keep working.
  const diffStatus = diffState.state.status;
  useEffect(() => {
    if (!keepFocus.current) return;
    const a = document.activeElement;
    if (a === null || a === document.body) root.current?.focus({ preventScroll: true });
  }, [path, diffStatus]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await api.patch(reviewId, { refresh: true });
      await props.reload();
      setBehind(false);
    } catch (e) {
      setHint(`Refresh failed: ${errorMessage(e)}. Check your connection and try again.`);
    } finally {
      setRefreshing(false);
    }
  };

  const jumpTo = (w: { path: string; line?: number | undefined; side?: "new" | "old" | undefined }) => {
    select(w.path);
    setPendingOpen(false);
    if (w.line !== undefined) {
      setScrollTo({ n: ++seq.current, side: w.side ?? "new", line: w.line });
      setHint(`${w.path}:${w.line}. Press j or k to move between changes.`);
    }
  };

  // The panel returns focus to its opener; opened from the header's "⋯" that opener is gone, so the review takes it back
  // (its keys keep working).
  const closePending = () => {
    setPendingOpen(false);
    // Two frames: the panel's own return to its opener runs in the first.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const now = document.activeElement;
        if (!now || now === document.body) root.current?.focus({ preventScroll: true });
      }),
    );
  };

  // The composer's field held focus; the review's keys need it back on the review when the box closes.
  const closeComposer = () => {
    setComposer(null);
    root.current?.focus({ preventScroll: true });
  };

  const saveComposer = async (c: { n: number; state: ComposerState }, v: ComposerValue): Promise<string | null> => {
    const s = c.state;
    let problem: string | null;
    if (s.kind === "line" && file) {
      problem = anchorProblem(hunks, s.anchor, v.suggestion !== undefined);
      problem ??= await actions.addComment(lineCommentInput(file.path, s.anchor, v.body, v.suggestion));
    } else if (s.kind === "file" && file) problem = await actions.addComment(fileCommentInput(file.path, v.body));
    else if (s.kind === "general") problem = await actions.addComment(generalCommentInput(v.body));
    else if (s.kind === "edit")
      problem = await actions.updateComment(s.comment, { body: v.body, ...(v.suggestion !== undefined ? { suggestion: v.suggestion } : {}) });
    else problem = null;
    if (!problem) closeComposer();
    return problem;
  };

  const composerEl =
    composer && (file || composer.state.kind === "general" || (composer.state.kind === "edit" && !composer.state.comment.path)) ? (
      <ComposerFor
        key={composer.n}
        state={composer.state}
        path={file?.path ?? ""}
        after={after}
        onSave={(v) => saveComposer(composer, v)}
        onCancel={closeComposer}
      />
    ) : null;

  const commented = useMemo<Marked[]>(
    () =>
      comments
        .filter((c) => c.path === path && c.line !== undefined)
        .map((c) => ({ side: c.side ?? "new", start: c.start_line ?? c.line ?? 1, end: c.line ?? 1 })),
    [comments, path],
  );
  const flagged = useMemo<Marked[]>(
    () => findings.filter((f) => f.path === path && f.status === "new").map((f) => ({ side: "new", start: f.start_line, end: f.end_line })),
    [findings, path],
  );
  const diffCol = useRef<HTMLDivElement>(null);
  const filesCol = useRef<HTMLDivElement>(null);
  const diffWidth = useWidth(diffCol);
  const [storedFilesWidth, setFilesWidth] = usePersistentState(PREFS.reviewFilesWidth, FILES_WIDTH_CODEC);
  const maxFilesWidth = width !== null ? Math.max(FILES_MIN, Math.min(FILES_MAX, width - DIFF_MIN_PX)) : FILES_MAX;
  const filesWidth = Math.max(FILES_MIN, Math.min(maxFilesWidth, storedFilesWidth));
  const [diffMode, setDiffMode] = usePersistentState(PREFS.reviewDiffLayout, DIFF_LAYOUT_CODEC);
  const split = resolveReviewDiffLayout(diffMode, review.config?.prefer ?? "auto", diffWidth) === "split";
  const fileThreads = useMemo(() => (path === null ? { inline: [], apart: [] } : threadsOfFile(threadList, path)), [threadList, path]);
  // One column has no editor for the removed side: those threads wait in the list under the toolbar instead of at a wrong line.
  const drawn = useMemo(() => (split ? fileThreads.inline : fileThreads.inline.filter((t) => t.side === "new")), [split, fileThreads]);
  const apart = useMemo(
    () => (split ? fileThreads.apart : [...fileThreads.apart, ...fileThreads.inline.filter((t) => t.side === "old")]),
    [split, fileThreads],
  );
  const zones = useMemo<readonly DiffZone[]>(
    () => (drawn.length === 0 ? EMPTY_ZONES : drawn.map((t) => ({ key: t.id, side: t.side, line: t.line ?? 1 }))),
    [drawn],
  );
  const rows = useMemo(() => threadRows(drawn, apart), [drawn, apart]);
  const showThread = (id: string | null, row: ThreadRow | null) => {
    setCurrentThread(id);
    if (row?.drawn && row.thread.line !== undefined) setScrollTo({ side: row.thread.side, line: row.thread.line, n: ++seq.current });
  };
  const stepThreadBy = (dir: 1 | -1) => {
    if (rows.length === 0) return setHint("This file has no threads.");
    const id = stepThread(
      rows.map((r) => r.thread.id),
      currentThread,
      dir,
    );
    if (id === null) return setHint(dir === 1 ? "That was the last thread in this file." : "That was the first thread in this file.");
    setThreadsOpen(true);
    showThread(id, rows.find((r) => r.thread.id === id) ?? null);
    setThreadFocus((n) => n + 1);
  };
  const onKey = (a: ReviewKeyAction) => {
    if (a === "next-change" || a === "prev-change") keepFocus.current = diffCol.current?.contains(document.activeElement) ?? false;
    if (a === "next-thread" || a === "prev-thread") return stepThreadBy(a === "next-thread" ? 1 : -1);
    if (a === "next-change") stepChangeBy(1);
    else if (a === "prev-change") stepChangeBy(-1);
    else if (a === "next-file") stepFileBy(1);
    else if (a === "prev-file") stepFileBy(-1);
    else if (a === "viewed") toggleViewed();
    else startLine(selection.current, a === "suggest");
  };
  useReviewKeys(root, onKey);

  const actionsRef = useLatest(actions);
  const toggleGroup = useCallback((g: ReviewGroup) => setOpened((o) => (o.has(g) ? new Set([...o].filter((x) => x !== g)) : new Set([...o, g]))), []);
  const handleFileViewed = useCallback((p: string, v: boolean) => void actionsRef.current.setViewed(p, v), [actionsRef]);

  const threadActions = useMemo<ThreadActions>(
    () => ({
      reply: (t, body) => actionsRef.current.addComment({ in_reply_to: t.id, body }),
      deleteReply: (c) => void actionsRef.current.deleteComment(c),
      readOnly: review.state === "closed",
    }),
    [actionsRef, review.state],
  );
  const threadById = useMemo(() => new Map(threadList.map((x) => [x.id, x])), [threadList]);
  const renderZone = (key: string) => {
    const t = threadById.get(key);
    // R2: a thread unfolded in the list above the diff is not drawn twice: its place in the code keeps one quiet line that says
    // where it is (the zone measures itself, so the code closes up). Folding it in the list brings the card back here.
    if (t && threadsOpen && currentThread === t.id)
      return (
        <div data-thread-above className="flex h-ctl-sm max-w-thread items-center gap-1.5 pr-4 font-sans text-xs text-fg-3">
          <Glyph icon={MessageSquare} size={14} />
          Thread open above
        </div>
      );
    return t ? (
      // R4: the card starts on the code's left edge and keeps a reading width; no side inset of its own.
      <div className="max-w-thread py-2 pr-4 font-sans">
        <ThreadCard
          thread={t}
          pending={pendingReplies.get(t.id) ?? []}
          draft={drafts.get(t.id) ?? null}
          onDraft={(body) => setDraft(t.id, body)}
          actions={threadActions}
          now={now}
        />
      </div>
    ) : null;
  };
  const kit = props.commands;
  const pickerEl = narrow ? <FilePicker sections={shownSections} selected={path} onSelect={select} /> : undefined;

  const body = (
    <div ref={root} tabIndex={-1} className="relative flex h-full min-h-0 min-w-0 flex-col bg-panel outline-none" data-review>
      <ReviewHeader
        review={review}
        viewed={data.files.viewed_count}
        pending={comments.length}
        findings={findings.filter((f) => f.status === "new").length}
        unresolved={unresolved}
        behind={behind}
        overviewOpen={overview}
        refreshing={refreshing}
        runs={kit ? <kit.Bar /> : null}
        checkout={<CheckoutMenu checkout={checkout} review={review} />}
        checkoutItems={checkoutItems(checkout, review)}
        onOverview={() => setOverview((o) => !o)}
        onPending={() => setPendingOpen((o) => !o)}
        onSubmit={() => setSheet(true)}
        onRefresh={() => void refresh()}
        onBack={props.onBack}
      />
      {overview && (
        <Overview
          review={review}
          facts={[`${data.files.viewed_count} of ${review.totals.files} viewed`, ...(unresolved > 0 ? [plural(unresolved, "unresolved thread")] : [])].join(
            " · ",
          )}
        />
      )}
      <CheckoutBanner checkout={checkout} />
      {threads.load.status === "error" && (
        <div role="status" className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line px-4 py-1.5 text-sm">
          <span className="text-fg-2">The existing comments did not load: {threads.load.message}.</span>
          <Button size="sm" variant="secondary" onClick={threads.refresh}>
            Retry
          </Button>
        </div>
      )}
      <Banners
        review={review}
        newCommits={newCommits}
        onlyNew={onlyNew}
        count={sinceReview(files).length}
        onOnlyNew={setOnlyNew}
        api={api}
        onReopened={props.reload}
      />
      <div className="flex min-h-0 flex-1">
        {!narrow && file && (
          <div ref={filesCol} style={{ width: filesWidth }} className="relative flex shrink-0 flex-col border-r border-line">
            <div className="min-h-0 flex-1 overflow-y-auto">
              <FileList sections={shownSections} selected={path} opened={opened} onToggleGroup={toggleGroup} onSelect={select} onViewed={handleFileViewed} />
            </div>
            <SidebarResizeHandle
              target={filesCol}
              edge="right"
              label="Resize review file list"
              width={filesWidth}
              min={FILES_MIN}
              max={maxFilesWidth}
              defaultWidth={FILES_WIDTH}
              onCommit={setFilesWidth}
            />
          </div>
        )}
        {file ? (
          <div ref={diffCol} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <DiffPane
              file={file}
              diff={path === null ? { status: "idle" } : diffState.state}
              {...(diff ? { texts } : {})}
              onRetry={diffState.retry}
              theme={props.theme}
              loadMonaco={props.loadMonaco}
              split={split}
              onDiffLayout={setDiffMode}
              ignoreWhitespace={ignoreWhitespace}
              expanded={expanded}
              sinceReview={filterSince}
              rawUrl={(side) => api.rawUrl(reviewId, file.path, side)}
              commented={commented}
              flagged={flagged}
              reveal={reveal}
              zones={zones}
              renderZone={renderZone}
              scrollTo={scrollTo}
              threadsToggle={<ThreadsToggle rows={rows} open={threadsOpen} onToggle={() => setThreadsOpen((o) => !o)} />}
              threadList={
                <ThreadList
                  rows={rows}
                  open={threadsOpen}
                  current={currentThread}
                  focusSeq={threadFocus}
                  onCurrent={showThread}
                  pending={pendingReplies}
                  drafts={drafts}
                  onDraft={setDraft}
                  actions={threadActions}
                  now={now}
                />
              }
              onToggleWhitespace={() => setIgnoreWhitespace((x) => !x)}
              onToggleExpanded={() => setExpanded((x) => !x)}
              onViewed={(v) => void actions.setViewed(file.path, v)}
              onFileComment={() => setComposer({ n: ++seq.current, state: { kind: "file" } })}
              onStepChange={stepChangeBy}
              onAnchor={(a) => startLine(a, false)}
              onSelection={(a) => {
                selection.current = a;
                if (a) setCursor({ path, index: cursorFor(blocks, a) });
                setEdge(null);
              }}
              composer={composerEl}
              {...(pickerEl ? { picker: pickerEl, onStepFile: (dir: 1 | -1) => stepFileBy(dir) } : {})}
              // The review's code: its read-only worktree while it is the project's workspace, else the project's folder.
              onOpenAt={(line) => code.openFile(checkout.inWorkspace ? "@review" : review.folder, file.path, line ? { line, column: 1 } : undefined)}
              openWhere={checkout.inWorkspace ? "in the read-only copy" : `in ${review.folder}`}
            />
            {hint && (
              <p role="status" className={cn("shrink-0 border-t border-line px-4 py-1.5 text-xs text-fg-2")}>
                {hint}
              </p>
            )}
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col">
            <EmptyState title={filterSince ? "Nothing changed since your review" : "No changed files"}>
              {filterSince ? "Turn off “Only what changed since your review” to read the whole pull request." : "This review has no file changes."}
            </EmptyState>
            {composerEl}
          </div>
        )}
      </div>
      {kit && <kit.Panel />}
      <DirtyDialog checkout={checkout} />
      {pendingOpen && (
        <PendingPanel
          comments={comments}
          findings={findings}
          problem={actions.problem}
          onJump={jumpTo}
          onEdit={(c) => {
            setPendingOpen(false);
            setComposer({ n: ++seq.current, state: { kind: "edit", comment: c } });
            if (c.path) select(c.path);
          }}
          onDelete={(c) => void actions.deleteComment(c)}
          onDecide={(f: ReviewFinding, d) => void actions.decideFinding(f, d)}
          onGeneral={() => {
            setPendingOpen(false);
            setComposer({ n: ++seq.current, state: { kind: "general" } });
          }}
          onClose={closePending}
        />
      )}
      <Presence show={sheet}>
        <SubmitSheet
          api={api}
          review={review}
          onClose={() => setSheet(false)}
          onSubmitted={() => void props.reload()}
          onCommentsChanged={() => void props.reload()}
        />
      </Presence>
    </div>
  );
  return kit ? (
    <kit.Provider reviewId={reviewId} worktreePresent={review.worktree_present}>
      {body}
    </kit.Provider>
  ) : (
    body
  );
}

/** Where `j` continues from after the reader clicked or selected `a`: that change, or the one before the next change. */
function cursorFor(blocks: readonly ChangeBlock[], a: Anchor): number | null {
  const i = blockAt(blocks, a.side, a.start);
  if (i === null) return blocks.length ? blocks.length - 1 : null;
  const b = blocks[i];
  const exact = b?.side === a.side && a.start >= b.line && a.start <= b.end;
  const at = exact ? i : i - 1;
  return at < 0 ? null : at;
}

function ComposerFor(props: { state: ComposerState; path: string; after: string; onSave(v: ComposerValue): Promise<string | null>; onCancel(): void }) {
  const s = props.state;
  if (s.kind === "line") {
    const where = commentWhere({ path: props.path, line: s.anchor.end, ...(s.anchor.start < s.anchor.end ? { start_line: s.anchor.start } : {}) });
    const lines = s.anchor.start < s.anchor.end ? `lines ${s.anchor.start}–${s.anchor.end}` : `line ${s.anchor.start}`;
    return (
      <Composer
        heading={`Comment on ${where}${s.anchor.side === "old" ? " (removed side)" : ""}`}
        {...(s.anchor.side === "new" ? { suggestFor: lines } : {})}
        initialBody=""
        initialSuggestion={s.suggest ? linesOf(props.after, s.anchor.start, s.anchor.end) : undefined}
        linesText={linesOf(props.after, s.anchor.start, s.anchor.end)}
        saveLabel="Add comment"
        onSave={props.onSave}
        onCancel={props.onCancel}
      />
    );
  }
  if (s.kind === "edit") {
    const c = s.comment;
    const canSuggest = c.suggestion !== undefined || (c.path !== undefined && c.line !== undefined && (c.side ?? "new") === "new");
    return (
      <Composer
        heading={`Edit comment · ${commentWhere(c)}`}
        {...(canSuggest ? { suggestFor: commentWhere(c) } : {})}
        initialBody={c.body}
        initialSuggestion={c.suggestion}
        linesText=""
        saveLabel="Save comment"
        onSave={props.onSave}
        onCancel={props.onCancel}
      />
    );
  }
  return (
    <Composer
      heading={s.kind === "file" ? `Comment on the file ${props.path}` : "General comment on the review"}
      initialBody=""
      initialSuggestion={undefined}
      linesText=""
      saveLabel="Add comment"
      onSave={props.onSave}
      onCancel={props.onCancel}
    />
  );
}

function Banners(props: {
  review: Review;
  newCommits: boolean;
  onlyNew: boolean;
  count: number;
  onOnlyNew(v: boolean): void;
  api: ReviewApi;
  onReopened(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reopen = async () => {
    setBusy(true);
    setError(null);
    try {
      await props.api.patch(props.review.id, { state: "open" });
      await props.onReopened();
    } catch (e) {
      setError(`${errorMessage(e)}. Try again.`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {props.review.state === "closed" && (
        <div role="status" className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line px-4 py-1.5 text-sm">
          <span className="text-fg-2">This review is closed. You can read it; reopen it to comment.</span>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void reopen()}>
            Reopen
          </Button>
          {error && <span className="text-xs text-err">{error}</span>}
        </div>
      )}
      {props.newCommits && (
        <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-1.5 text-sm">
          <span className="text-warn">
            New commits since your review: {props.count} {props.count === 1 ? "file" : "files"} changed.
          </span>
          <Checkbox label="Only what changed since your review" checked={props.onlyNew} onChange={props.onOnlyNew} />
        </div>
      )}
    </>
  );
}

/** The shape of the finished screen (decision 77): title row, meta line, a list on the left and the diff's lines on the right. */
function ReviewSkeleton() {
  return (
    <div className="flex h-full min-h-0 flex-col" aria-busy aria-label="Loading the review">
      <div className="flex h-ctl-lg shrink-0 items-center gap-2 px-pane shadow-[inset_0_-1px_0_var(--octo-line)]">
        <div className="ml-2 h-3 w-2/5 rounded-sm bg-hover" />
        <div className="ml-auto h-3 w-20 rounded-sm bg-hover" />
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="shrink-0 border-r border-line px-pane pt-1 max-md:hidden" style={{ width: FILES_WIDTH }}>
          <SkeletonList count={9} size="md" widths={[70, 52, 64, 44, 58, 66, 40, 60, 48]} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2 p-4">
          {[88, 72, 80, 46, 92, 60, 76, 34, 84, 68].map((w, i) => (
            <div key={i} className="h-3 rounded-sm bg-hover" style={{ width: `${w}%` }} />
          ))}
        </div>
      </div>
    </div>
  );
}

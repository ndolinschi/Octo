import { ChevronRight } from "lucide-react";
import { Button } from "../primitives/Button";
import { CommandLine } from "../primitives/CommandLine";
import { Glyph } from "../primitives/Glyph";
import { Notice } from "../primitives/Notice";
import {
  forwardRef,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { cn } from "../../lib/cn";
import { fileKey, fileName, parentPath } from "../../lib/files";
import { useCompactFolders } from "../../lib/compactFoldersPref";
import { useFileIconTheme } from "../../lib/fileIconsPref";
import { TreeScrollController } from "../../lib/treeScroll";
import { useAppBridge } from "../../state/app";
import { useCode } from "../../state/code";
import { useOptionalProject } from "../../state/project";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { isNode, treeRows, TYPE_AHEAD_MS, typeAhead, type NodeRow, type Row, type StateRow } from "./treeRows";
import { computeTreeWindow, FILE_TREE_VIRTUAL_THRESHOLD, treeRowTop } from "./treeWindow";
import { useOptionalComments } from "../../state/comments";
import { CommentCount, commentsDescription } from "./CommentCount";
import { fileIcon } from "../primitives/fileIcons";
import { Highlight } from "../primitives/Highlight";
import { MiddleText } from "../primitives/MiddleText";
import { distinctSplit } from "../../lib/distinctSplit";
import { useLatest, useMediaQuery } from "../../lib/hooks";
import { copyText, useDelayedLoading } from "../../lib/hooksMore";
import { usePhone } from "../../lib/phone";
import { Spinner } from "../primitives/Status";
import { Menu, type MenuItem } from "../primitives/Menu";
import { Presence } from "../primitives/Presence";
import { chatMention } from "../../lib/chatMention";
import { addToChat, canAddToChat } from "../../state/chatInsert";
import type { FileTreeAction } from "./FileTreeActionsDialog";
import { deviceMayWorkspace, mayChangeProject } from "../../lib/remoteDevice";
import { useHost } from "../../state/host";
import type { VscodeIconsApi } from "./vscodeIcons";

const FileTreeActionsDialog = lazy(() => import("./FileTreeActionsDialog"));

let loadedVscodeIcons: VscodeIconsApi | null = null;
let vscodeIconsPromise: Promise<VscodeIconsApi> | null = null;

function useVscodeIcons(enabled: boolean): VscodeIconsApi | null {
  const [api, setApi] = useState<VscodeIconsApi | null>(() => loadedVscodeIcons);
  useEffect(() => {
    if (!enabled || loadedVscodeIcons) return;
    let alive = true;
    vscodeIconsPromise ??= import("./vscodeIcons").then((m) => {
      loadedVscodeIcons = m.vscodeIconsApi;
      return m.vscodeIconsApi;
    });
    void vscodeIconsPromise.then((resolved) => {
      if (alive) setApi(resolved);
    });
    return () => {
      alive = false;
    };
  }, [enabled]);
  return enabled ? (api ?? loadedVscodeIcons) : null;
}

/**
 * Indent per level (polish step 4, E2: was 16). A root folder is the tree's section head and its entries start on its own
 * edge, so the 24px glyph box of level n ≥ 2 starts at (n − 2) × 12: five levels deep a name still starts 76px in.
 */
const INDENT = 12;
const indentOf = (level: number) => Math.max(0, level - 2) * INDENT;

/** Updates a row's path tooltip lazily on hover/focus so tree expansion avoids full-DOM layout reads. */
function updateRowTip(row: HTMLDivElement) {
  const path = row.dataset.path;
  if (!path) return;
  const label = row.querySelector<HTMLElement>("[data-label]");
  const cut = row.dataset.root !== undefined || row.dataset.compact !== undefined || (label !== null && label.scrollWidth > label.clientWidth + 1);
  if (cut) {
    if (row.title !== path) row.title = path;
    if (row.dataset.tip !== undefined && row.dataset.tip !== path) row.dataset.tip = path;
  } else {
    if (row.hasAttribute("title")) row.removeAttribute("title");
    if (row.dataset.tip !== undefined) delete row.dataset.tip;
  }
}

/**
 * Nesting depth as a spacer (a width, not padding: indents are structure, not spacing). G2 (2026-11-18): it carries the
 * indent guides, a 1px `line` under each ancestor's glyph, drawn only while the tree is hovered or focused (styles.css,
 * `.octo-tree-indent`; a background, so nothing moves).
 */
function Indent({ px }: { px: number }) {
  return px > 0 ? <span aria-hidden className="octo-tree-indent shrink-0 self-stretch" style={{ width: px }} /> : null;
}

type TreeNodeRowProps = {
  row: NodeRow;
  selected: boolean;
  tabbable: boolean;
  isFirstRoot: boolean;
  /** Every root's label: a root keeps the part that tells it from the others ("product-con…facade-service"). */
  roots: readonly string[];
  comments: number;
  query: string;
  vscodeIcons: VscodeIconsApi | null;
  setRowRef: (id: string, el: HTMLDivElement | null) => void;
  onFocusRow: (id: string) => void;
  onKeyDownRow: (e: KeyboardEvent, row: Row) => void;
  onActivateRow: (row: Row) => void;
  onMenuRow: (row: NodeRow, at: { x: number; y: number }) => void;
};

function sameNodeRow(a: NodeRow, b: NodeRow): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.name !== b.name ||
    a.expanded !== b.expanded ||
    a.level !== b.level ||
    a.title !== b.title ||
    a.folder !== b.folder ||
    a.path !== b.path ||
    a.paths.length !== b.paths.length
  )
    return false;
  for (let i = 0; i < a.paths.length; i++) if (a.paths[i] !== b.paths[i]) return false;
  return true;
}

const TreeNodeRow = memo(
  function TreeNodeRow({
    row,
    selected,
    tabbable,
    isFirstRoot,
    roots,
    comments,
    query,
    vscodeIcons,
    setRowRef,
    onFocusRow,
    onKeyDownRow,
    onActivateRow,
    onMenuRow,
  }: TreeNodeRowProps) {
    const indent = indentOf(row.level);
    const isRoot = row.kind === "dir" && row.path === "";
    const Icon = row.kind === "file" ? fileIcon(row.name) : null;
    const chain = row.paths.length > 1;
    const attachRef = useCallback(
      (el: HTMLDivElement | null) => {
        setRowRef(row.id, el);
        if (chain) for (const p of row.paths) setRowRef(fileKey(row.folder, p), el);
      },
      [setRowRef, row.id, row.folder, row.paths, chain],
    );
    return (
      <div
        // A compact row answers for each of its directories, so revealing one scrolls to it (decision 98).
        ref={attachRef}
        role="treeitem"
        aria-level={row.level}
        tabIndex={tabbable ? 0 : -1}
        aria-expanded={row.kind === "dir" ? row.expanded : undefined}
        aria-selected={selected}
        aria-description={row.kind === "file" ? commentsDescription(comments) : undefined}
        data-path={row.title}
        data-touch-menu=""
        data-root={isRoot || undefined}
        data-compact={chain || undefined}
        onPointerEnter={(e) => updateRowTip(e.currentTarget)}
        onFocus={(e) => {
          updateRowTip(e.currentTarget);
          onFocusRow(row.id);
        }}
        onKeyDown={(e) => onKeyDownRow(e, row)}
        onClick={() => onActivateRow(row)}
        onContextMenu={(e) => {
          e.preventDefault();
          onMenuRow(row, { x: e.clientX, y: e.clientY });
        }}
        className={cn(
          "flex h-ctl-xs shrink-0 items-center rounded-sm px-1 text-sm press-row focus-inset touch:h-ctl-lg",
          selected ? "bg-active" : "hover:bg-hover",
          isRoot && !isFirstRoot && "mt-2",
        )}
      >
        <Indent px={indent} />
        {/* One 24px glyph column (decided once, v6.2): every folder and file icon at a level shares one vertical center
          (aligned with `.octo-tree-indent` guides) and every label starts on one edge. */}
        <span aria-hidden className="grid size-6 shrink-0 place-items-center text-fg-3">
          {vscodeIcons ? (
            <img
              src={row.kind === "dir" ? vscodeIcons.folderIcon(row.name, row.expanded) : vscodeIcons.fileIcon(row.name)}
              alt=""
              className="size-4 shrink-0"
              draggable={false}
            />
          ) : Icon ? (
            <Glyph icon={Icon} size={14} />
          ) : (
            <Glyph icon={ChevronRight} size={14} className={cn("transition-[rotate] duration-base", row.kind === "dir" && row.expanded && "rotate-90")} />
          )}
        </span>
        <span data-label className={cn("ml-1.5 min-w-0 truncate", isRoot ? "text-xs font-medium text-fg-3" : "text-fg")} title={chain ? row.title : row.name}>
          {/* A root keeps what tells it from the other roots; a compact chain ("com/wsgc/…/config") keeps its last folder. */}
          {isRoot ? (
            <MiddleText text={row.name} split={distinctSplit(row.name, roots)} />
          ) : chain ? (
            <MiddleText text={row.name} split={distinctSplit(row.name)} />
          ) : query && row.kind === "file" ? (
            <Highlight text={row.name} query={query} />
          ) : (
            row.name
          )}
        </span>
        {vscodeIcons && row.kind === "dir" && row.expanded && (
          <span aria-hidden className="ml-1.5 grid size-4 shrink-0 place-items-center text-fg-3">
            <Glyph icon={ChevronRight} size={12} className="rotate-90" />
          </span>
        )}
        {comments > 0 && (
          <span className="ml-auto pr-1 pl-2">
            <CommentCount count={comments} />
          </span>
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.selected === next.selected &&
    prev.tabbable === next.tabbable &&
    prev.isFirstRoot === next.isFirstRoot &&
    prev.roots === next.roots &&
    prev.comments === next.comments &&
    prev.query === next.query &&
    prev.vscodeIcons === next.vscodeIcons &&
    prev.setRowRef === next.setRowRef &&
    prev.onFocusRow === next.onFocusRow &&
    prev.onKeyDownRow === next.onKeyDownRow &&
    prev.onActivateRow === next.onActivateRow &&
    prev.onMenuRow === next.onMenuRow &&
    sameNodeRow(prev.row, next.row),
);

export type FileTreeHandle = { focusFirst(): void };

/**
 * ARIA tree of the project's folders; directories load when expanded. With `filter`, only files whose
 * folder-relative path contains it (case-insensitive) are shown, with their ancestors expanded; the
 * caller loads the folders first (`indexFiles`). Rows: 24px (G2; 40 under touch, 44 on a phone), radius 6, 12px per level,
 * [24px glyph box: chevron for folders, type glyph for files] 4 [name] … — one anatomy for folders and files, so siblings
 * share one label edge. A root folder is a section head on the same edges: a meta caption (12px, `fg-3`, medium) with its chevron, 8px above every root but the first.
 */
export const FileTree = forwardRef<
  FileTreeHandle,
  {
    folders: { label: string; path: string }[];
    filter?: string;
    /** Opens a file (default: `code.openFile`, which shows it in the side group). */
    onOpenFile?(folder: string, path: string): void;
    /** ↑ from the first row (back to the filter input). */
    onExitTop?(): void;
    label?: string;
  }
>(function FileTree({ folders, filter = "", onOpenFile, onExitTop, label = "Project files" }, handle) {
  const bridge = useAppBridge();
  const code = useCode();
  const counts = useOptionalComments()?.counts;
  const { dirs, isExpanded, ensureDir, selectedKey, revealTick, loadedFiles } = code;
  const query = filter.trim().toLowerCase();

  const indexedFiles = useMemo(() => loadedFiles.map((f) => ({ folder: f.folder, path: f.path, lower: f.path.toLowerCase() })), [loadedFiles]);

  const only = useMemo(() => {
    if (!query) return null;
    const keys = new Set<string>();
    for (const f of indexedFiles) {
      if (!f.lower.includes(query)) continue;
      keys.add(fileKey(f.folder, f.path));
      let cur = f.path;
      while (cur) {
        const slash = cur.lastIndexOf("/");
        cur = slash < 0 ? "" : cur.slice(0, slash);
        const pk = fileKey(f.folder, cur);
        if (keys.has(pk)) break;
        keys.add(pk);
      }
    }
    return keys;
  }, [query, indexedFiles]);

  const compact = useCompactFolders();
  const iconTheme = useFileIconTheme();
  const vscodeIcons = useVscodeIcons(iconTheme === "vscode");
  const allRows = useMemo(() => treeRows(folders, dirs, isExpanded, only, compact), [folders, dirs, isExpanded, only, compact]);
  // Loading rows appear only for slow folders (after 200ms) and then stay ≥300ms.
  const slow = useDelayedLoading(allRows.some((r) => r.kind === "loading"));
  const rows = useMemo(() => (slow ? allRows : allRows.filter((r) => r.kind !== "loading")), [allRows, slow]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ row: NodeRow; x: number; y: number } | null>(null);
  const [action, setAction] = useState<FileTreeAction | null>(null);
  // New, rename and delete are workspace routes (rules.go): a device without that permission is not offered them.
  const canWrite = deviceMayWorkspace(useHost().remoteDevice);
  const openMenu = useCallback((row: NodeRow, at: { x: number; y: number }) => setMenu({ row, ...at }), []);
  const treeEl = useRef<HTMLDivElement>(null);
  const refs = useRef(new Map<string, HTMLDivElement>());
  const pendingFocusRef = useRef<string | null>(null);
  const scrollCtrl = useRef(new TreeScrollController());
  const typed = useRef({ text: "", at: 0 });
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const phone = usePhone();
  const rowHeight = phone ? 44 : coarsePointer ? 40 : 24;

  const setRowRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) refs.current.set(id, el);
    else refs.current.delete(id);
  }, []);

  // Expanded directories (roots start expanded) load as soon as they are visible.
  useEffect(() => {
    for (const r of allRows) if (r.kind === "loading") ensureDir(r.folder, r.path);
  }, [allRows, ensureDir]);

  // Arm a scroll only when a link/reveal/selection changes — never when opening or closing subfolders.
  useEffect(() => {
    scrollCtrl.current.sync(revealTick, selectedKey);
  }, [revealTick, selectedKey]);

  const { ids, idSet, idIndex, compactAlias } = useMemo(() => {
    const list: string[] = [];
    const set = new Set<string>();
    const indexMap = new Map<string, number>();
    const alias = new Map<string, string>();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r) continue;
      list.push(r.id);
      set.add(r.id);
      indexMap.set(r.id, i);
      if (isNode(r) && r.paths.length > 1) {
        for (const p of r.paths) alias.set(fileKey(r.folder, p), r.id);
      }
    }
    return { ids: list, idSet: set, idIndex: indexMap, compactAlias: alias };
  }, [rows]);
  // A directory revealed in the middle of a compact row selects that row (decision 98).
  const selectedId = selectedKey ? (compactAlias.get(selectedKey) ?? selectedKey) : null;
  const tabId = focusId && idSet.has(focusId) ? focusId : selectedId && idSet.has(selectedId) ? selectedId : ids[0];

  const firstRoot = useMemo(() => rows.find((r) => r.kind === "dir" && r.path === ""), [rows]);
  const rootGapIndexes = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r && isNode(r) && r.kind === "dir" && r.path === "" && r !== firstRoot) out.push(i);
    }
    return out;
  }, [rows, firstRoot]);
  const hasRootError = useMemo(() => rows.some((r) => r.kind === "error" && r.path === ""), [rows]);
  const virtualActive = !hasRootError && rows.length > FILE_TREE_VIRTUAL_THRESHOLD;
  const [scrollMetrics, setScrollMetrics] = useState<{ scrollTop: number; viewportHeight: number }>({ scrollTop: 0, viewportHeight: 0 });
  const win = useMemo(
    () =>
      virtualActive
        ? computeTreeWindow({
            count: rows.length,
            rowHeight,
            rootGapIndexes,
            scrollTop: scrollMetrics.scrollTop,
            viewportHeight: scrollMetrics.viewportHeight,
          })
        : { virtual: false, start: 0, end: rows.length, topPad: 0, bottomPad: 0, totalHeight: 0 },
    [virtualActive, rows.length, rowHeight, rootGapIndexes, scrollMetrics],
  );

  useLayoutEffect(() => {
    const scroller = treeEl.current?.parentElement;
    if (!virtualActive || !scroller) return;
    let frame = 0;
    const sync = () => {
      frame = 0;
      const scrollTop = scroller.scrollTop;
      const viewportHeight = scroller.clientHeight || 600;
      const next = computeTreeWindow({ count: rows.length, rowHeight, rootGapIndexes, scrollTop, viewportHeight });
      setScrollMetrics((cur) => {
        const curWin = computeTreeWindow({
          count: rows.length,
          rowHeight,
          rootGapIndexes,
          scrollTop: cur.scrollTop,
          viewportHeight: cur.viewportHeight,
        });
        if (curWin.start === next.start && curWin.end === next.end && curWin.topPad === next.topPad && curWin.bottomPad === next.bottomPad) {
          return cur;
        }
        return { scrollTop, viewportHeight };
      });
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    sync();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(scroller);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [virtualActive, rows.length, rowHeight, rootGapIndexes]);

  useEffect(() => {
    const key = scrollCtrl.current.consume(revealTick, selectedKey, (k) => refs.current.has(k));
    if (key) {
      refs.current.get(key)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (virtualActive && selectedKey && scrollCtrl.current.isPendingFor(revealTick, selectedKey)) {
      const idx = idIndex.get(selectedId ?? selectedKey);
      const scroller = treeEl.current?.parentElement;
      if (idx !== undefined && scroller) {
        const vh = scroller.clientHeight || 600;
        const top = treeRowTop(idx, rowHeight, rootGapIndexes);
        scroller.scrollTop = Math.max(0, top - vh / 2);
        setScrollMetrics({ scrollTop: scroller.scrollTop, viewportHeight: vh });
      }
    }
  }, [revealTick, selectedKey, selectedId, rows, virtualActive, idIndex, rowHeight, rootGapIndexes, win.start, win.end]);

  useLayoutEffect(() => {
    const pendingId = pendingFocusRef.current;
    if (!pendingId) return;
    const el = refs.current.get(pendingId);
    if (el) {
      pendingFocusRef.current = null;
      el.focus();
    }
  }, [win.start, win.end]);

  const virtualActiveRef = useLatest(virtualActive);
  const idIndexRef = useLatest(idIndex);
  const rowHeightRef = useLatest(rowHeight);
  const rootGapIndexesRef = useLatest(rootGapIndexes);

  const focus = useCallback(
    (id: string | undefined) => {
      if (!id) return;
      setFocusId(id);
      const mounted = refs.current.get(id);
      if (mounted) {
        pendingFocusRef.current = null;
        mounted.focus();
        return;
      }
      if (virtualActiveRef.current) {
        const idx = idIndexRef.current.get(id);
        const scroller = treeEl.current?.parentElement;
        if (idx !== undefined && scroller) {
          pendingFocusRef.current = id;
          const rh = rowHeightRef.current;
          const vh = scroller.clientHeight || 600;
          const top = treeRowTop(idx, rh, rootGapIndexesRef.current);
          const bottom = top + rh;
          if (top < scroller.scrollTop) scroller.scrollTop = top;
          else if (bottom > scroller.scrollTop + vh) scroller.scrollTop = bottom - vh;
          setScrollMetrics({ scrollTop: scroller.scrollTop, viewportHeight: vh });
        }
      }
    },
    [virtualActiveRef, idIndexRef, rowHeightRef, rootGapIndexesRef],
  );

  useImperativeHandle(handle, () => ({
    // While filtering, the first match (not its folder) is where ↓ from the input lands.
    focusFirst: () => focus((query ? rows.find((r) => r.kind === "file")?.id : undefined) ?? ids[0]),
  }));

  const codeRef = useLatest(code);
  const onOpenFileRef = useLatest(onOpenFile);
  const onExitTopRef = useLatest(onExitTop);
  const queryRef = useLatest(query);
  const rowsRef = useLatest(rows);
  const idsRef = useLatest(ids);

  const activate = useCallback(
    (row: Row) => {
      const c = codeRef.current;
      if (row.kind === "file") (onOpenFileRef.current ?? c.openFile)(row.folder, row.path);
      else if (row.kind === "dir") {
        if (!queryRef.current) {
          scrollCtrl.current.cancel();
          c.setExpanded(row.folder, row.paths, !row.expanded);
        }
      } else if (row.kind === "error") c.reloadDir(row.folder, row.path);
    },
    [onOpenFileRef, codeRef, queryRef],
  );

  const onKeyDown = useCallback(
    (e: KeyboardEvent, row: Row) => {
      if (e.target !== e.currentTarget) return;
      const curIds = idsRef.current;
      const curRows = rowsRef.current;
      const c = codeRef.current;
      const i = curIds.indexOf(row.id);
      const parentId = () => {
        if (row.kind !== "dir" && row.kind !== "file") return fileKey(row.folder, row.path);
        return row.head ? fileKey(row.folder, parentPath(row.head)) : undefined;
      };
      const moves: Record<string, () => void> = {
        ArrowDown: () => focus(curIds[i + 1]),
        ArrowUp: () => (i === 0 && onExitTopRef.current ? onExitTopRef.current() : focus(curIds[i - 1])),
        Home: () => focus(curIds[0]),
        End: () => focus(curIds[curIds.length - 1]),
        ArrowRight: () => {
          if (row.kind !== "dir") return;
          if (!row.expanded) {
            scrollCtrl.current.cancel();
            c.setExpanded(row.folder, row.paths, true);
          } else focus(curIds[i + 1]);
        },
        ArrowLeft: () => {
          if (row.kind === "dir" && row.expanded && !queryRef.current) {
            scrollCtrl.current.cancel();
            c.setExpanded(row.folder, row.paths, false);
          } else focus(parentId());
        },
        Enter: () => activate(row),
        " ": () => activate(row),
      };
      const fn = moves[e.key];
      if (fn) {
        e.preventDefault();
        fn();
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const t = typed.current;
        t.text = (e.timeStamp - t.at > TYPE_AHEAD_MS ? "" : t.text) + e.key;
        t.at = e.timeStamp;
        // A word being typed may still match the focused row; a first letter moves on from it.
        const id = typeAhead(curRows, t.text.length > 1 ? i - 1 : i, t.text);
        if (id) {
          e.preventDefault();
          focus(id);
        }
      }
    },
    [idsRef, rowsRef, focus, onExitTopRef, codeRef, queryRef, activate],
  );

  const roots = useMemo(() => folders.map((f) => f.label), [folders]);
  const visibleRows = win.virtual ? rows.slice(win.start, win.end) : rows;
  return (
    <div
      ref={treeEl}
      role="tree"
      aria-label={label}
      style={win.virtual ? { paddingTop: win.topPad, paddingBottom: win.bottomPad } : undefined}
      className="flex flex-col"
    >
      {visibleRows.map((row) => {
        const indent = indentOf(row.level);
        if (!isNode(row)) {
          if (row.kind === "error" && row.path === "") {
            return (
              <div
                key={row.id}
                ref={(el) => setRowRef(row.id, el)}
                role="treeitem"
                aria-selected={false}
                aria-level={row.level}
                tabIndex={row.id === tabId ? 0 : -1}
                onFocus={() => setFocusId(row.id)}
                onKeyDown={(e) => onKeyDown(e, row)}
                className="my-1 rounded-sm px-1 focus-inset"
              >
                <RootErrorCard row={row} onRetry={() => code.reloadDir(row.folder, row.path)} />
              </div>
            );
          }
          const errText = row.errorDetail?.message ?? row.error;
          const errTip = [errText, row.errorDetail?.hint].filter(Boolean).join(" — ") || undefined;
          return (
            <div
              key={row.id}
              ref={(el) => setRowRef(row.id, el)}
              role="treeitem"
              aria-selected={false}
              aria-level={row.level}
              tabIndex={row.id === tabId ? 0 : -1}
              onFocus={() => setFocusId(row.id)}
              onKeyDown={(e) => onKeyDown(e, row)}
              aria-disabled={row.kind === "loading" || undefined}
              aria-busy={row.kind === "loading" || undefined}
              className="flex h-ctl-xs shrink-0 items-center gap-1 rounded-sm px-1 text-xs text-fg-3 focus-inset touch:h-ctl-lg"
            >
              <Indent px={indent} />
              <span className="grid size-6 shrink-0 place-items-center">{row.kind === "loading" && <Spinner size="xs" />}</span>
              {row.kind === "loading" ? (
                "Loading…"
              ) : (
                <>
                  <span className="min-w-0 truncate" title={errTip}>
                    Couldn't load{errText ? `: ${errText}` : ""}
                  </span>
                  <Button variant="quiet" size="xs" tabIndex={-1} onClick={() => code.reloadDir(row.folder, row.path)} className="ml-auto">
                    Retry
                  </Button>
                </>
              )}
            </div>
          );
        }
        return (
          <TreeNodeRow
            key={row.id}
            row={row}
            selected={row.id === selectedId}
            tabbable={row.id === tabId}
            isFirstRoot={row === firstRoot}
            roots={roots}
            comments={row.kind === "file" ? (counts?.get(row.id) ?? 0) : 0}
            query={query}
            vscodeIcons={vscodeIcons}
            setRowRef={setRowRef}
            onFocusRow={setFocusId}
            onKeyDownRow={onKeyDown}
            onActivateRow={activate}
            onMenuRow={openMenu}
          />
        );
      })}
      {query && rows.length === 0 && <p className="flex h-ctl-sm items-center px-2 text-xs text-fg-3">No files match</p>}
      <Presence show={menu !== null}>
        {menu && (
          <Menu
            label={menu.row.name}
            x={menu.x}
            y={menu.y}
            items={rowMenu(
              menu.row,
              {
                canCreate: canWrite,
                canMkdir: canWrite && Boolean(bridge.createDirectory),
                canRename: canWrite && Boolean(bridge.renameFile),
                canDelete: canWrite && Boolean(bridge.deleteFile),
              },
              setAction,
            )}
            onClose={() => setMenu(null)}
          />
        )}
      </Presence>
      <Presence show={action !== null}>
        {action && (
          <Suspense fallback={null}>
            <FileTreeActionsDialog action={action} {...(onOpenFile ? { onOpenFile } : {})} onClose={() => setAction(null)} />
          </Suspense>
        )}
      </Presence>
    </div>
  );
});

type RowMenuCaps = { canCreate: boolean; canMkdir: boolean; canRename: boolean; canDelete: boolean };

/**
 * G4: a row's right-click menu: New file / New folder (on folders and roots), Rename / Delete (on non-root items),
 * Add to chat (the file or folder as a mention in the composer), Copy path, and Copy filename.
 * A compact row's menu acts on its last directory, as in VS Code (decision 98).
 */
function rowMenu(row: NodeRow, caps: RowMenuCaps, onAction: (action: FileTreeAction) => void): MenuItem[] {
  const isRoot = row.kind === "dir" && row.path === "";
  const dirPath = row.kind === "dir" ? row.path : parentPath(row.path);
  const items: MenuItem[] = [];
  if (row.kind === "dir" && caps.canCreate) {
    items.push({ id: "new-file", label: "New file…", run: () => onAction({ kind: "new-file", folder: row.folder, dirPath }) });
    if (caps.canMkdir) {
      items.push({ id: "new-folder", label: "New folder…", run: () => onAction({ kind: "new-folder", folder: row.folder, dirPath }) });
    }
  }
  if (!isRoot && (caps.canRename || caps.canDelete)) {
    if (items.length > 0) items.push({ id: "sep-crud", separator: true });
    if (caps.canRename) {
      items.push({
        id: "rename",
        label: "Rename…",
        run: () => onAction({ kind: "rename", folder: row.folder, path: row.path, isDir: row.kind === "dir" }),
      });
    }
    if (caps.canDelete) {
      items.push({
        id: "delete",
        label: "Delete…",
        run: () => onAction({ kind: "delete", folder: row.folder, path: row.path, isDir: row.kind === "dir" }),
      });
    }
  }
  if (items.length > 0) items.push({ id: "sep-copy", separator: true });
  if (!isRoot && canAddToChat()) {
    items.push({ id: "chat", label: "Add to chat", run: () => void addToChat(chatMention(row.path)) });
  }
  if (!isRoot) {
    items.push({
      id: "path",
      label: "Copy path",
      run: () => void copyText(row.path),
    });
    items.push({
      id: "filename",
      label: "Copy filename",
      run: () => void copyText(fileName(row.path)),
    });
  } else {
    items.push({
      id: "path",
      label: "Copy folder name",
      run: () => void copyText(row.folder),
    });
  }
  return items;
}

/** Readable recovery card for a root folder that failed to load (missing folder, vanished worktree, permission denied). */
function RootErrorCard({ row, onRetry }: { row: StateRow; onRetry(): void }) {
  const bridge = useAppBridge();
  const ws = useOptionalWorkspace();
  const mayChange = mayChangeProject(useHost().remoteDevice);
  const projectCtx = useOptionalProject();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [startingSession, setStartingSession] = useState(false);

  const detail = row.errorDetail;
  const errCode = detail?.code ?? null;
  const message = `${(detail?.message ?? row.error ?? `Couldn't load ${row.folder}`).replace(/\.$/, "")}.`;
  const hint = detail?.hint;
  const hasDetails = Boolean(detail?.details || detail?.command);
  const isFolderMissing = errCode === "folder_missing" || detail?.action === "open_settings";
  const isWorkspaceError = errCode === "workspace_missing" || errCode === "workspace_not_found";

  const activeSid = ws?.focusedSessionId ?? projectCtx?.state.sessions.defaultId ?? null;
  const sessions = projectCtx?.state.sessions.list ?? [];
  const fallbackSession = isWorkspaceError
    ? (sessions.find((s) => s.id !== activeSid && (!s.workspace?.id || s.workspace.id === "shared") && (s.default || s.current)) ??
      sessions.find((s) => s.id !== activeSid && (!s.workspace?.id || s.workspace.id === "shared")) ??
      (projectCtx?.state.sessions.defaultId && projectCtx.state.sessions.defaultId !== activeSid
        ? sessions.find((s) => s.id === projectCtx.state.sessions.defaultId)
        : undefined))
    : undefined;

  const recoverWorkspace = () => {
    if (!ws || !projectCtx) return;
    if (fallbackSession) {
      ws.showSession(fallbackSession.id);
      return;
    }
    if (startingSession) return;
    setStartingSession(true);
    void bridge
      .createSession(projectCtx.projectId, { workspace: { kind: "shared" } })
      .then(
        ({ session }) => {
          projectCtx.applySession({ kind: "upsert", session });
          ws.showSession(session.id);
        },
        () => projectCtx.reload(),
      )
      .finally(() => setStartingSession(false));
  };

  return (
    <Notice
      tone="error"
      form="block"
      className="text-xs"
      actions={
        <>
          <Button size="xs" variant="secondary" onClick={onRetry}>
            Retry
          </Button>
          {isFolderMissing && ws && mayChange && (
            <Button size="xs" variant="secondary" onClick={ws.openSettings}>
              Project settings
            </Button>
          )}
          {isWorkspaceError && ws && projectCtx && (
            <Button size="xs" variant="secondary" loading={startingSession} disabled={startingSession} onClick={recoverWorkspace}>
              {fallbackSession
                ? !fallbackSession.workspace?.id || fallbackSession.workspace.id === "shared"
                  ? "Switch to shared session"
                  : "Switch to default session"
                : "New shared session"}
            </Button>
          )}
          {hasDetails && (
            <Button size="xs" variant="quiet" aria-expanded={detailsOpen} onClick={() => setDetailsOpen((o) => !o)}>
              {detailsOpen ? "Hide details" : "Details"}
            </Button>
          )}
        </>
      }
    >
      <span className="text-fg">{message}</span>
      {hint && <span className="mt-1 block text-xs text-fg-3">{hint.replace(/`/g, "")}</span>}
      {detailsOpen && hasDetails && (
        <div className="mt-2 flex flex-col gap-1.5">
          {detail?.command && <CommandLine command={detail.command} />}
          {detail?.details && <p className="font-mono text-xs break-words whitespace-pre-wrap text-fg-3">{detail.details}</p>}
        </div>
      )}
    </Notice>
  );
}

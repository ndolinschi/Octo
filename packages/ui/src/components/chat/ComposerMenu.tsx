import { useHost } from "../../state/host";
import { mayChangeProject } from "../../lib/remoteDevice";
import type { Bridge, PluginAgent } from "@octo/agent-client";
import { AtSign, CircleAlert, FileDiff, MessageSquare, Paperclip, type LucideIcon } from "lucide-react";
import { GLYPH } from "../primitives/glyphs";
import { Glyph } from "../primitives/Glyph";
import { SearchField } from "../primitives/SearchField";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { splitKey } from "../../lib/files";
import type { KeyedProblem } from "../../lsp/hub";
import { useAppBridge } from "../../state/app";
import { useOptionalCode } from "../../state/code";
import { useOptionalProject } from "../../state/project";
import { loadTurnChanges, turnChangesEntry } from "../../state/turnChanges";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import type { PickerSection } from "../../lib/picker";
import { fileIcon } from "../primitives/fileIcons";
import { usePresence } from "../primitives/Presence";
import { PopupList, popupOptionId, POPUP_PANEL } from "../primitives/PopupList";
import { popupMove } from "../primitives/popupNav";
import { useCloseOnScroll } from "../primitives/popupScroll";
import { useLatest } from "../../lib/hooks";
import { usePhone } from "../../lib/phone";
import { PhoneComposerSheet } from "./PhoneComposerSheet";

/** What picking an entry does: text goes into the composer at the trigger (or the caret); `run` does something else. */
export type MenuPick = { insert: string } | { run(): void };

type Entry = { id: string; group: string; label: string; detail?: string; hint: string; icon: LucideIcon; match: string; pick: MenuPick };

const FILES_SHOWN = 8;
const SEARCH_DEBOUNCE_MS = 120;
/** Above the composer box when typed; 4px above the "+" chip when opened by it (decision 56). */
const GAP = 6;
const CHIP_GAP = 4;

type FileHit = { folder: string; path: string };
type ScopedHits = { projectId: string; workspaceId: string | undefined; items: readonly FileHit[] };

const NO_HITS: readonly FileHit[] = [];
const NO_PROBLEMS: readonly KeyedProblem[] = [];
const NO_SUB = () => () => undefined;

const plugins = new WeakMap<Bridge, Promise<PluginAgent[]>>();
function availableAgents(bridge: Bridge): Promise<PluginAgent[]> {
  let p = plugins.get(bridge);
  if (!p) {
    p = bridge.listPlugins().then(
      (list) => list.flatMap((pl) => pl.agents.filter((a) => a.available)),
      () => {
        plugins.delete(bridge);
        return [];
      },
    );
    plugins.set(bridge, p);
  }
  return p;
}

export type ComposerMenuHandle = { onKeyDown(e: KeyboardEvent): boolean };

/**
 * The composer's "+" menu: one searchable list above the composer (overlay, radius 10, 28px rows, 8
 * visible, the match highlighted, the selected row's hint on the right). Opened by the "+" button
 * (it then has its own search field) or by typing `/` or `@` at the start of a word (the composer's
 * text after the trigger is the query and focus stays in the composer: ↑/↓/Enter/Tab/Esc are forwarded).
 * Keys follow decision 95 (`popupNav`): both inputs are text fields, so plain Home / End move the caret and Ctrl+Home / End jump;
 * Tab accepts the active row only as the mention menu (a completion of what is typed); in the "+" menu Tab keeps focus in its
 * search field, the panel's only focusable element, and focus leaving the panel closes it. Resizing the window closes it, as
 * `Menu` and `Popover` do (B9).
 * Groups appear only with entries: Context (@Changes, @Problems), Files (open files first + walked + server search),
 * Agents (available plugin ACP agents), Comments (pending), Project actions; Attach (image, mention a file) comes first.
 */
export const ComposerMenu = forwardRef<
  ComposerMenuHandle,
  {
    anchor: RefObject<HTMLElement | null>;
    /** The composer box: the menu is as wide as it; when it is the anchor too, the menu sits above it. */
    box: RefObject<HTMLElement | null>;
    /** Query typed in the composer after the trigger; null when opened by the button (own search field). */
    query: string | null;
    listId: string;
    onActive(id: string | null): void;
    pendingComments: number;
    onOpenComments(): void;
    /** "Image…": the host's file dialog or the platform's. */
    onPickImage(): void;
    onPick(pick: MenuPick): void;
    /** `escape`: Esc closed it (opened by the button, focus goes back to the button; after a pick or a click it goes to the text). */
    onClose(reason?: "escape"): void;
    /** Direction 7: the mode and model chips, which the phone's "+" sheet carries (the row has no room for them). */
    chips?: ReactNode;
    /** "Folders" and "Session": what the request goes to, one entry each (they were chips of the control row); they open their own menus. */
    sendTo?: readonly { id: string; label: string; icon: LucideIcon; run(): void }[];
  }
>(function ComposerMenu(props, handle) {
  const bridge = useAppBridge();
  const code = useOptionalCode();
  const proj = useOptionalProject();
  const ws = useOptionalWorkspace();
  const mayChange = mayChangeProject(useHost().remoteDevice);
  const state = usePresence();
  const [ownQuery, setOwnQuery] = useState("");
  const query = (props.query ?? ownQuery).trim().toLowerCase();
  const [agents, setAgents] = useState<PluginAgent[]>([]);
  const [remoteHits, setRemoteHits] = useState<ScopedHits | null>(null);
  // The pick belongs to the query it was made under: typing starts again from the first row.
  const [pick, setPick] = useState<{ query: string; id: string | null }>({ query: "", id: null });
  const selected = pick.query === query ? pick.id : null;
  const setSelected = (id: string) => setPick({ query, id });
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom?: number; top?: number; width: number; maxHeight: number } | null>(null);
  const { onActive, onClose } = props;
  // Direction 7: on the phone the "+" opens a sheet first (attach, mention or run, mode, model, folder); "Mention" opens this list.
  const [sheet, setSheet] = useState(usePhone() && props.query === null);

  const projectId = proj?.projectId ?? ws?.projectId ?? null;
  const changesEntry = useMemo(() => (projectId ? turnChangesEntry(bridge, projectId) : null), [bridge, projectId]);
  const turnChanges = useSyncExternalStore(
    changesEntry
      ? (l) => {
          changesEntry.listeners.add(l);
          return () => changesEntry.listeners.delete(l);
        }
      : NO_SUB,
    () => changesEntry?.data ?? null,
  );
  useEffect(() => {
    if (projectId && changesEntry) void loadTurnChanges(bridge, projectId, changesEntry);
  }, [bridge, projectId, changesEntry]);

  const intel = code?.intel;
  const problems = useSyncExternalStore(intel ? intel.subscribe : NO_SUB, () => (intel ? intel.allProblems() : NO_PROBLEMS));

  useEffect(() => {
    let alive = true;
    void availableAgents(bridge).then((a) => alive && setAgents(a));
    return () => {
      alive = false;
    };
  }, [bridge]);
  const indexFiles = code?.indexFiles;
  useEffect(() => indexFiles?.(), [indexFiles]);

  const workspaceId = code?.workspaceId;
  // Server-side file search fallback so `@` finds deep/unwalked files instantaneously in large repositories.
  useEffect(() => {
    const searchFiles = bridge.searchProjectFiles;
    if (!projectId || !searchFiles || query.length < 2) return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void searchFiles.call(bridge, projectId, { q: query, mode: "name", limit: FILES_SHOWN, ...(workspaceId ? { workspaceId } : {}) }).then(
        (matches) => {
          if (alive) setRemoteHits({ projectId, workspaceId, items: matches.map((m) => ({ folder: m.folder, path: m.path })) });
        },
        () => {
          if (alive) setRemoteHits({ projectId, workspaceId, items: NO_HITS });
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [bridge, projectId, workspaceId, query]);

  const activeRemoteHits =
    projectId && query.length >= 2 && remoteHits?.projectId === projectId && remoteHits.workspaceId === workspaceId ? remoteHits.items : NO_HITS;

  // Pre-normalize open editor files + walked files + server search hits outside `query` so keystrokes don't rebuild maps/sets.
  const normalizedFiles = useMemo(() => {
    const openSet = new Set<string>();
    const merged: { folder: string; path: string; fullPath: string; base: string }[] = [];
    const seen = new Set<string>();
    const addFile = (folder: string, path: string, isOpen = false) => {
      const fullPath = `${folder}/${path}`;
      if (isOpen) openSet.add(fullPath);
      if (seen.has(fullPath)) return;
      seen.add(fullPath);
      const base = path.slice(path.lastIndexOf("/") + 1);
      merged.push({ folder, path, fullPath, base });
    };
    for (const f of code?.files ?? []) {
      if (f.status === "ready") addFile(f.folder, f.path, true);
    }
    for (const f of code?.loadedFiles ?? []) addFile(f.folder, f.path);
    for (const f of activeRemoteHits) addFile(f.folder, f.path);

    const basenameCounts = new Map<string, number>();
    const foldersSeen = new Set<string>();
    for (const f of merged) {
      basenameCounts.set(f.base, (basenameCounts.get(f.base) ?? 0) + 1);
      foldersSeen.add(f.folder);
    }
    const multiFolder = foldersSeen.size > 1;
    return merged.map((f) => {
      const detailed = multiFolder ? f.fullPath : f.path;
      const mention = (basenameCounts.get(f.base) ?? 0) <= 1 ? `@${f.base}` : `@${detailed}`;
      return {
        path: f.path,
        fullPath: f.fullPath,
        fullPathLower: f.fullPath.toLowerCase(),
        base: f.base,
        baseLower: f.base.toLowerCase(),
        openRank: openSet.has(f.fullPath) ? 0 : 1,
        mention,
      };
    });
  }, [code?.files, code?.loadedFiles, activeRemoteHits]);

  const entries = useMemo(() => {
    const out: Entry[] = [
      // C6: attaching comes first, in its own clearly named group; project actions are a separate group below.
      {
        id: "attach:image",
        group: "Attach",
        label: "Attach file…",
        hint: "From this computer",
        icon: Paperclip,
        match: "attach file image picture photo screenshot document",
        pick: { run: props.onPickImage },
      },
      { id: "attach:file", group: "Attach", label: "Mention a file", hint: "Type @", icon: AtSign, match: "mention file path", pick: { insert: "@" } },
    ];
    for (const t of props.sendTo ?? []) {
      out.push({ id: `to:${t.id}`, group: "This message", label: t.label, hint: "Open", icon: t.icon, match: t.label, pick: { run: t.run } });
    }

    // Cursor-style smart @Context mentions: @Changes and @Problems.
    const changedPaths: string[] = [];
    const seenChanged = new Set<string>();
    for (const turn of turnChanges ?? []) {
      for (const f of turn.files) {
        if (seenChanged.has(f.path)) continue;
        seenChanged.add(f.path);
        changedPaths.push(f.path);
        if (changedPaths.length >= 12) break;
      }
      if (changedPaths.length >= 12) break;
    }
    if (changedPaths.length > 0) {
      out.push({
        id: "ctx:changes",
        group: "Context",
        label: "Changes",
        detail: `${changedPaths.length} changed ${changedPaths.length === 1 ? "file" : "files"}`,
        hint: "Insert mentions",
        icon: FileDiff,
        match: "changes diff modified files recent edits git",
        pick: { insert: `${changedPaths.map((p) => `@${p}`).join(" ")} ` },
      });
    }
    if (problems.length > 0) {
      const errs = problems.filter((p) => p.problem.severity === "error").length;
      const warns = problems.filter((p) => p.problem.severity === "warning").length;
      const summary = [errs ? `${errs} ${errs === 1 ? "error" : "errors"}` : "", warns ? `${warns} ${warns === 1 ? "warning" : "warnings"}` : ""]
        .filter(Boolean)
        .join(", ");
      const lines = problems.slice(0, 12).map(({ key, problem }) => {
        const { path } = splitKey(key);
        return `- ${path}:${problem.line} (${problem.severity}): ${problem.message}`;
      });
      out.push({
        id: "ctx:problems",
        group: "Context",
        label: "Problems",
        detail: summary || `${problems.length} diagnostics`,
        hint: "Insert diagnostics",
        icon: CircleAlert,
        match: "problems errors warnings diagnostics lint lsp",
        pick: { insert: `Problems:\n${lines.join("\n")}\n` },
      });
    }

    const hits = query ? normalizedFiles.filter((f) => f.fullPathLower.includes(query)) : normalizedFiles;
    // Ranked: open editor files first, then name matches before path matches, then shorter paths.
    hits
      .slice()
      .sort(
        (a, b) =>
          a.openRank - b.openRank || (query ? Number(!a.baseLower.includes(query)) - Number(!b.baseLower.includes(query)) : 0) || a.path.length - b.path.length,
      )
      .slice(0, FILES_SHOWN)
      .forEach((f) => {
        out.push({
          id: `file:${f.fullPath}`,
          group: "Files",
          label: f.base,
          detail: f.fullPath,
          hint: f.openRank === 0 ? "Open" : "Mention file",
          icon: fileIcon(f.path),
          match: f.fullPath,
          pick: { insert: `${f.mention} ` },
        });
      });
    for (const a of agents) {
      const text = `Use the ${a.label} agent for this.`;
      out.push({
        id: `agent:${a.id}`,
        group: "Agents",
        label: a.label,
        detail: "Coding agent",
        hint: "Insert",
        icon: GLYPH.agent,
        match: a.label,
        pick: { insert: `${text} ` },
      });
    }
    if (props.pendingComments > 0) {
      const label = `Review ${props.pendingComments}\u00a0pending ${props.pendingComments === 1 ? "comment" : "comments"}`;
      out.push({ id: "comments", group: "Comments", label, hint: "Open", icon: MessageSquare, match: label, pick: { run: props.onOpenComments } });
    }
    if (ws) {
      const actions: (readonly [string, string, LucideIcon, () => void])[] = [
        ...(mayChange ? ([["settings", "Project settings", GLYPH.settings, ws.openSettings]] as const) : []),
        ...(ws.toolEnabled("agents") ? ([["agents", "Show agents", GLYPH.agents, () => ws.openTool("agents")]] as const) : []),
        ...(ws.toolEnabled("notes") ? ([["notes", "Show notes", GLYPH.notes, () => ws.openTool("notes")]] as const) : []),
        ...(ws.toolEnabled("files") ? ([["files", "Show files", GLYPH.files, () => ws.openTool("files")]] as const) : []),
        ...(ws.toolEnabled("details") ? ([["details", "Show project details", GLYPH.details, () => ws.openTool("details")]] as const) : []),
      ];
      for (const [id, label, icon, run] of actions) out.push({ id: `action:${id}`, group: "Project", label, hint: "Run", icon, match: label, pick: { run } });
    }
    return query ? out.filter((e) => e.group === "Files" || e.match.toLowerCase().includes(query)) : out;
  }, [normalizedFiles, turnChanges, problems, agents, props.pendingComments, props.onOpenComments, props.onPickImage, props.sendTo, ws, mayChange, query]);

  // Entries are keyed by id; the selection survives the list changing under it while its row is still there.
  const current = entries.find((e) => e.id === selected) ?? entries[0] ?? null;
  const currentId = current?.id ?? null;
  const optionId = (id: string) => popupOptionId(props.listId, id);
  useEffect(() => onActive(currentId === null ? null : popupOptionId(props.listId, currentId)), [onActive, props.listId, currentId]);
  useEffect(() => () => onActive(null), [onActive]);

  // Above its anchor, on the anchor's left edge, as wide as the composer box (as the / menu) and never past the window. A window
  // resize closes it, as it closes `Menu` and `Popover` (B9): the anchor moves after the resize, so a measure on `resize` was stale.
  const close = useLatest(onClose);
  useLayoutEffect(() => {
    const r = props.anchor.current?.getBoundingClientRect();
    const b = props.box.current?.getBoundingClientRect();
    if (r && b) {
      const width = Math.min(b.width, window.innerWidth - 16);
      const gap = props.anchor.current === props.box.current ? GAP : CHIP_GAP;
      const left = Math.max(8, Math.min(b.left, window.innerWidth - width - 8));
      const below = r.top < 140 && window.innerHeight - r.bottom > r.top;
      const maxHeight = Math.max(120, below ? window.innerHeight - r.bottom - 14 : r.top - 14);
      setPos(below ? { left, top: r.bottom + gap, width, maxHeight } : { left, bottom: window.innerHeight - r.top + gap, width, maxHeight });
    }
    let lastWidth = window.innerWidth;
    const onResize = () => {
      const width = window.innerWidth;
      if (document.documentElement.hasAttribute("data-phone") && width === lastWidth) return;
      lastWidth = width;
      close.current();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [props.anchor, props.box, close]);
  useCloseOnScroll(state === "open" && !sheet, panel, () => props.anchor.current, onClose);

  // Opened by the button, the search field takes focus once the panel exists (it renders after `pos`).
  const placed = pos !== null;
  useEffect(() => {
    if (props.query === null && placed && !sheet) search.current?.focus({ preventScroll: true });
  }, [props.query, placed, sheet]);
  // Focus that leaves the "+" menu's search for anything but the menu or its button closes it (decision 95); a move to nothing
  // (the window lost focus) does not.
  const plus = props.query === null;
  useEffect(() => {
    const el = panel.current;
    if (!plus || !el) return;
    const left = (e: FocusEvent) => {
      const to = e.relatedTarget;
      if (to instanceof Node && !el.contains(to) && !props.anchor.current?.contains(to)) onClose();
    };
    el.addEventListener("focusout", left);
    return () => el.removeEventListener("focusout", left);
  }, [plus, placed, onClose, props.anchor, sheet]);
  useEffect(() => {
    if (sheet) return;
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !props.anchor.current?.contains(t) && !props.box.current?.contains(t)) onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [onClose, props.anchor, props.box, sheet]);

  const onPick = useLatest(props.onPick);
  const choose = (e: Entry | undefined) => e && onPick.current(e.pick);

  const keys = (e: KeyboardEvent): boolean => {
    const to = popupMove(
      e,
      true,
      entries.map((x) => x.id),
      currentId,
    );
    if (to !== null) {
      setSelected(to);
      return true;
    }
    // In the "+" menu Tab moves focus, and the search field is the panel's only focusable element: it stays there.
    if (e.key === "Tab" && props.query === null) return true;
    if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      if (!current) return false;
      choose(current);
      return true;
    }
    if (e.key === "Escape") {
      onClose("escape");
      return true;
    }
    return false;
  };
  useImperativeHandle(handle, () => ({ onKeyDown: keys }));

  const sections = useMemo<PickerSection[]>(() => {
    const byGroup = new Map<string, PickerSection>();
    for (const e of entries) {
      let section = byGroup.get(e.group);
      if (!section) {
        section = { title: e.group, rows: [] };
        byGroup.set(e.group, section);
      }
      const Icon = e.icon;
      section.rows.push({
        id: e.id,
        label: e.label,
        hint: e.hint,
        lead: <Glyph icon={Icon} size={14} />,
        run: () => onPick.current(e.pick),
        ...(e.detail ? { title: e.detail } : {}),
        ...(e.detail && e.group === "Files"
          ? { detail: e.detail.slice(0, e.detail.lastIndexOf("/")), pathDetail: true }
          : e.detail && e.group === "Context"
            ? { detail: e.detail }
            : {}),
      });
    }
    return [...byGroup.values()];
  }, [entries, onPick]);

  if (!pos) return null;
  if (sheet)
    return (
      <PhoneComposerSheet
        chips={props.chips}
        sendTo={props.sendTo?.map((t) => ({
          ...t,
          run: () => {
            onClose();
            t.run();
          },
        }))}
        // 7i: dismissing the sheet (Close, the scrim, Esc, the system Back) gives focus back to the "+" that opened it.
        onClose={() => onClose("escape")}
        onImage={() => {
          onClose();
          props.onPickImage();
        }}
        onMenu={() => setSheet(false)}
      />
    );
  return createPortal(
    <div
      ref={panel}
      data-composer-menu
      data-inline={props.query !== null || undefined}
      data-state={state}
      inert={state === "closed"}
      style={pos}
      className={POPUP_PANEL}
    >
      {props.query === null && (
        <SearchField
          ref={search}
          variant="header"
          clearOnEscape={false}
          label="Search files, agents and actions"
          placeholder="Search files, agents, actions"
          value={ownQuery}
          onChange={setOwnQuery}
          onKeyDown={(e) => {
            if (keys(e)) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
          inputProps={{
            role: "combobox",
            "aria-expanded": true,
            "aria-controls": props.listId,
            ...(currentId !== null ? { "aria-activedescendant": optionId(currentId) } : {}),
          }}
        />
      )}
      <PopupList
        id={props.listId}
        label="Insert or run"
        sections={sections}
        activeId={currentId}
        onActive={setSelected}
        onChoose={(r) => r.run()}
        query={query}
        hintOnActive
        empty={code?.fileIndex.status === "loading" ? "Searching…" : "Nothing matches"}
      />
    </div>,
    document.body,
  );
});

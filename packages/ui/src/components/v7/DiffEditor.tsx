import type * as Monaco from "monaco-editor";
import { memo, useEffect, useRef, useState } from "react";
import type { MonacoApi } from "../../lib/buffers";
import { cn } from "../../lib/cn";
import { colourRemovedLines } from "../../lib/diffColours";
import { errorMessage } from "../../lib/format";
import { useAutoLayout, useLatest } from "../../lib/hooks";
import { monoFont } from "../../lib/monoFont";
import { usePhone } from "../../lib/phone";
import { useDelayedLoading } from "../../lib/hooksMore";
import { DIFF_FLASH_MS, type DiffLayout } from "../../lib/v7/changes";
import { usePanelVisible } from "../../state/panelVisible";
import { EditorContextMenu } from "../shared/EditorContextMenu";
import { Spinner } from "../primitives/Status";
import { DiffComments, type LineComment } from "./DiffComments";

import type { Theme } from "../../lib/theme";

/** What the diff needs from the editor chunk; the host passes the files feature's loader (Monaco loads only there). */
export type DiffMonaco = { monaco: MonacoApi; themeName(mode: Theme): string };

let uriSeq = 0;

/**
 * Monaco's diff editor for one change (v7 §1): read-only, unchanged regions folded, split or one column, whitespace
 * toggle. Changed lines flash their tone once per `flashKey` (decision 46). The modified side takes line comments.
 */
export const DiffEditor = memo(function DiffEditor(props: {
  loadMonaco(): Promise<DiffMonaco>;
  theme: Theme;
  path: string;
  before: string;
  after: string;
  layout: DiffLayout;
  ignoreWhitespace: boolean;
  /** Changing it flashes the changed lines (a newly shown diff, a revert). */
  flashKey: number;
  /** Lines that already carry a pending comment (a rail and a tint). */
  commented: readonly { start: number; end: number }[];
  onAddComment?(comment: LineComment): void;
  /** The first changed line of the modified side (null: none, or not computed yet), reported as the diff updates. */
  onFirstLine?(line: number | null): void;
  /** A click on a line number of the modified side. */
  onGoToLine?(line: number): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [mod, setMod] = useState<DiffMonaco | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [editor, setEditor] = useState<Monaco.editor.IStandaloneDiffEditor | null>(null);
  const panelVisible = usePanelVisible();
  useAutoLayout(host, editor, panelVisible);
  // Until the first diff of the shown texts is computed, Monaco shows both texts without colour, which reads as "no
  // changes" (WebKit took 2.4–3.8 s, Chromium 0.2–0.7): one loading state from the editor's chunk to the computed diff
  // (the text dimmed under the spinner), shown after 200 ms so a quick diff never shows it.
  const shown = useLatest({ path: props.path, before: props.before, after: props.after });
  const [diffed, setDiffed] = useState<{ path: string; before: string; after: string } | null>(null);
  const diffing = diffed?.path !== props.path || diffed.before !== props.before || diffed.after !== props.after;
  const loading = useDelayedLoading(!failed && (!mod || diffing));
  const shownTexts = useRef<{ before: string; after: string } | null>(null);
  const { loadMonaco } = props;
  const pathRef = useLatest(props.path);
  const firstLine = useLatest(props.onFirstLine);
  const goToLine = useLatest(props.onGoToLine);
  const phone = usePhone();

  useEffect(() => {
    let alive = true;
    loadMonaco().then(
      (m) => alive && setMod(m),
      (e: unknown) => alive && setFailed(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, [loadMonaco]);

  useEffect(() => {
    if (!mod || !host.current) return;
    const ed = mod.monaco.editor.createDiffEditor(host.current, {
      readOnly: true,
      originalEditable: false,
      automaticLayout: false,
      fontFamily: monoFont(),
      fontSize: 13,
      lineHeight: 20,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderOverviewRuler: false,
      overviewRulerLanes: 0,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 4, revealLineCount: 20 },
      glyphMargin: true,
      lineNumbersMinChars: 3,
      // Match ReviewDiff: 26px keeps ≥ 8px clear on both sides of the centred +/− marker (folding is off here).
      lineDecorationsWidth: 26,
      folding: false,
      renderLineHighlight: "none",
      stickyScroll: { enabled: false },
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false, alwaysConsumeMouseWheel: false },
      // A7.2: on the phone long lines wrap, as in a review: at 390 the visible parts of a changed line's − and + were the same.
      ...(phone ? { wordWrap: "on" as const, diffWordWrap: "inherit" as const } : { diffWordWrap: "off" as const }),
      renderMarginRevertIcon: false,
      ariaLabel: "Diff",
      contextmenu: false,
    });
    setEditor(ed);
    return () => {
      setEditor(null);
      const model = ed.getModel();
      ed.dispose();
      model?.original.dispose();
      model?.modified.dispose();
    };
  }, [mod, phone]);

  useEffect(() => {
    if (mod) mod.monaco.editor.setTheme(mod.themeName(props.theme));
  }, [mod, props.theme]);

  useEffect(() => {
    if (!editor) return;
    editor.updateOptions({ renderSideBySide: props.layout === "split", ignoreTrimWhitespace: props.ignoreWhitespace });
    // 7d: after the diff editor's own options (it hands each side its label again, empty, on every update).
    editor.getOriginalEditor().updateOptions({ ariaLabel: `${pathRef.current}, before` });
    editor.getModifiedEditor().updateOptions({ ariaLabel: `${pathRef.current}, after` });
  }, [editor, props.layout, props.ignoreWhitespace, pathRef]);

  useEffect(() => {
    if (!editor) return;
    editor.getOriginalEditor().updateOptions({ ariaLabel: `${props.path}, before` });
    editor.getModifiedEditor().updateOptions({ ariaLabel: `${props.path}, after` });
  }, [editor, props.path]);

  // Models per shown text; URIs carry the path so Monaco picks the language from the extension.
  useEffect(() => {
    if (!mod || !editor) return;
    const n = ++uriSeq;
    const uri = (side: string) => mod.monaco.Uri.from({ scheme: "octo-diff", path: `/${n}/${side}/${props.path}` });
    const original = mod.monaco.editor.createModel(props.before, undefined, uri("before"));
    const modified = mod.monaco.editor.createModel(props.after, undefined, uri("after"));
    const old = editor.getModel();
    firstLine.current?.(null);
    editor.setModel({ original, modified });
    old?.original.dispose();
    old?.modified.dispose();
    colourRemovedLines(mod.monaco, editor, original);
  }, [mod, editor, props.path, props.before, props.after, firstLine]);

  useEffect(() => {
    if (!mod || !editor) return;
    const report = () => {
      const changes = editor.getLineChanges();
      const first = changes?.[0];
      if (!changes) return;
      firstLine.current?.(first ? Math.max(1, first.modifiedStartLineNumber) : null);
      setDiffed(shown.current);
    };
    const sub = editor.onDidUpdateDiff(report);
    report();
    const down = editor.getModifiedEditor().onMouseDown((e) => {
      const line = e.target.position?.lineNumber;
      if (e.target.type === mod.monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS && line) goToLine.current?.(line);
    });
    return () => {
      sub.dispose();
      down.dispose();
    };
  }, [mod, editor, firstLine, goToLine, shown]);

  // Decision 46: once the diff is computed for a new flash key, its changed lines flash their tone.
  useEffect(() => {
    if (!editor) return;
    let done = false;
    let timer = 0;
    let a: Monaco.editor.IEditorDecorationsCollection | null = null;
    let r: Monaco.editor.IEditorDecorationsCollection | null = null;
    const flash = () => {
      const changes = editor.getLineChanges();
      if (done || !changes) return;
      done = true;
      const range = (start: number, end: number) => ({ startLineNumber: start, startColumn: 1, endLineNumber: Math.max(start, end), endColumn: 1 });
      const added = changes
        .filter((c) => c.modifiedEndLineNumber > 0)
        .map((c) => ({ range: range(c.modifiedStartLineNumber, c.modifiedEndLineNumber), options: { isWholeLine: true, className: "octo-v7-flash-add" } }));
      const removed = changes
        .filter((c) => c.originalEndLineNumber > 0)
        .map((c) => ({ range: range(c.originalStartLineNumber, c.originalEndLineNumber), options: { isWholeLine: true, className: "octo-v7-flash-del" } }));
      a = editor.getModifiedEditor().createDecorationsCollection(added);
      r = editor.getOriginalEditor().createDecorationsCollection(removed);
      timer = window.setTimeout(() => {
        a?.clear();
        r?.clear();
        a = null;
        r = null;
      }, DIFF_FLASH_MS + 100);
    };
    const sub = editor.onDidUpdateDiff(flash);
    // Same texts (a revert, a re-flash): the computed diff is current, flash now. New texts: wait for the new diff.
    const last = shownTexts.current;
    if (last?.before === props.before && last.after === props.after) flash();
    shownTexts.current = { before: props.before, after: props.after };
    return () => {
      sub.dispose();
      window.clearTimeout(timer);
      a?.clear();
      r?.clear();
    };
  }, [editor, props.flashKey, props.before, props.after]);

  return (
    <div className="relative min-h-0 flex-1" aria-busy={loading}>
      <div ref={host} className={cn("absolute inset-0 transition-opacity duration-150", loading && "opacity-40")} />
      {editor && <EditorContextMenu editor={editor.getModifiedEditor()} path={props.path} />}
      {editor && <EditorContextMenu editor={editor.getOriginalEditor()} path={props.path} />}
      {mod && editor && props.onAddComment && (
        <DiffComments key={props.path} monaco={mod.monaco} editor={editor} path={props.path} commented={props.commented} onAdd={props.onAddComment} />
      )}
      {failed && (
        <p role="alert" className="absolute inset-x-0 top-6 px-6 text-center text-sm text-err">
          The diff viewer did not load: {failed}. Reload the window to try again.
        </p>
      )}
      {loading && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <Spinner />
        </div>
      )}
    </div>
  );
});

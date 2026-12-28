/**
 * The only module that imports Monaco at runtime. It is reached exclusively through
 * `loadMonaco()` (a dynamic import), so Monaco, its CSS and its codicon font end up in
 * a lazily loaded chunk; workers are bundled locally by Vite (`?worker`), never fetched
 * from a CDN.
 *
 * Uses selective subpath imports instead of the `monaco-editor` barrel so unused built-in
 * language workers (`ts.worker` 6.9 MB, `css.worker` 1.1 MB, `html.worker` 0.7 MB — real
 * project LSPs in `src/lsp` provide language intelligence), unused `monaco-lsp-client`,
 * disabled contributions (`stickyScroll`, `contextmenu`, `quickCommand`, `colorPicker`,
 * `codelens`, etc.), and obscure legacy grammars are not bundled into desktop or web builds.
 */
import * as monaco from "monaco-editor/editor/editor.api";
import { jsonDefaults } from "monaco-editor/languages/features/json/register";

// Curated editor features actually used by CodeEditor, DiffEditor, ReviewDiff, EditorComments,
// InlineCompletion, and LspManager. Note: `inlineCompletions` must stay registered before
// `monaco.editor.create()` runs because Monaco snapshots EditorExtensionsRegistry once in
// CodeEditorWidget's constructor (late registration would never attach to an existing editor).
import "monaco-editor/features/bracketMatching/register";
import "monaco-editor/features/clipboard/register";
import "monaco-editor/features/codeAction/register";
import "monaco-editor/features/codeEditor/register";
import "monaco-editor/features/codicon/register";
import "monaco-editor/features/comment/register";
import "monaco-editor/features/cursorUndo/register";
import "monaco-editor/features/diffEditor/register";
import "monaco-editor/features/dnd/register";
import "monaco-editor/features/documentSymbols/register";
import "monaco-editor/features/find/register";
import "monaco-editor/features/folding/register";
import "monaco-editor/features/format/register";
import "monaco-editor/features/gotoError/register";
import "monaco-editor/features/gotoLine/register";
import "monaco-editor/features/gotoSymbol/register";
import "monaco-editor/features/hover/register";
import "monaco-editor/features/indentation/register";
import "monaco-editor/features/inlayHints/register";
import "monaco-editor/features/inlineCompletions/register";
import "monaco-editor/features/lineSelection/register";
import "monaco-editor/features/linesOperations/register";
import "monaco-editor/features/linkedEditing/register";
import "monaco-editor/features/links/register";
import "monaco-editor/features/longLinesHelper/register";
import "monaco-editor/features/multicursor/register";
import "monaco-editor/features/parameterHints/register";
import "monaco-editor/features/readOnlyMessage/register";
import "monaco-editor/features/referenceSearch/register";
import "monaco-editor/features/rename/register";
import "monaco-editor/features/semanticTokens/register";
import "monaco-editor/features/smartSelect/register";
import "monaco-editor/features/snippet/register";
import "monaco-editor/features/suggest/register";
import "monaco-editor/features/tokenization/register";
import "monaco-editor/features/wordHighlighter/register";
import "monaco-editor/features/wordOperations/register";
import "monaco-editor/features/wordPartOperations/register";

// Curated Monarch syntax definitions (~42 modern languages; each loads its tokenizer lazily on first file open).
import "monaco-editor/languages/definitions/bat/register";
import "monaco-editor/languages/definitions/clojure/register";
import "monaco-editor/languages/definitions/cpp/register";
import "monaco-editor/languages/definitions/csharp/register";
import "monaco-editor/languages/definitions/css/register";
import "monaco-editor/languages/definitions/dart/register";
import "monaco-editor/languages/definitions/dockerfile/register";
import "monaco-editor/languages/definitions/elixir/register";
import "monaco-editor/languages/definitions/fsharp/register";
import "monaco-editor/languages/definitions/go/register";
import "monaco-editor/languages/definitions/graphql/register";
import "monaco-editor/languages/definitions/handlebars/register";
import "monaco-editor/languages/definitions/hcl/register";
import "monaco-editor/languages/definitions/html/register";
import "monaco-editor/languages/definitions/ini/register";
import "monaco-editor/languages/definitions/java/register";
import "monaco-editor/languages/definitions/javascript/register";
import "monaco-editor/languages/definitions/julia/register";
import "monaco-editor/languages/definitions/kotlin/register";
import "monaco-editor/languages/definitions/less/register";
import "monaco-editor/languages/definitions/lua/register";
import "monaco-editor/languages/definitions/markdown/register";
import "monaco-editor/languages/definitions/mdx/register";
import "monaco-editor/languages/definitions/mysql/register";
import "monaco-editor/languages/definitions/objective-c/register";
import "monaco-editor/languages/definitions/perl/register";
import "monaco-editor/languages/definitions/pgsql/register";
import "monaco-editor/languages/definitions/php/register";
import "monaco-editor/languages/definitions/powershell/register";
import "monaco-editor/languages/definitions/protobuf/register";
import "monaco-editor/languages/definitions/python/register";
import "monaco-editor/languages/definitions/r/register";
import "monaco-editor/languages/definitions/restructuredtext/register";
import "monaco-editor/languages/definitions/ruby/register";
import "monaco-editor/languages/definitions/rust/register";
import "monaco-editor/languages/definitions/scala/register";
import "monaco-editor/languages/definitions/scss/register";
import "monaco-editor/languages/definitions/shell/register";
import "monaco-editor/languages/definitions/solidity/register";
import "monaco-editor/languages/definitions/sql/register";
import "monaco-editor/languages/definitions/swift/register";
import "monaco-editor/languages/definitions/typescript/register";
import "monaco-editor/languages/definitions/xml/register";
import "monaco-editor/languages/definitions/yaml/register";

import type { MonacoApi } from "../../lib/buffers";
import { CODE_PALETTES, type CodePalette as Palette } from "../../lib/codePalette";
import type { Theme } from "../../lib/theme";
import { LspManager as BaseLspManager, type LspManagerOptions } from "../../lsp/manager";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";

self.MonacoEnvironment = {
  getWorker(_id: string, label: string): Worker {
    if (label === "json") return new JsonWorker();
    return new EditorWorker();
  },
};

jsonDefaults.setDiagnosticsOptions({ validate: true, allowComments: true, trailingCommas: "ignore", enableSchemaRequest: false });

/* Themes derived from the UI tokens in styles.css; the palette is shared with the chat's code highlighter
   (`lib/codePalette.ts`), so code reads the same in the editor, the chat and the Markdown preview. */

/**
 * The editor's own chrome, from the UI tokens in styles.css (Monaco needs hex, so the values are written out here; keep them
 * equal to the tokens): the surface is the panel (`--octo-panel`), so the editor and the tree column are one surface split by
 * the column's hairline; the selection is `--octo-selection`; a find match is the accent at twice the selection's strength
 * (the current one) or at half of it (the others); the current line is the hover tint, never a box.
 */
type Chrome = {
  background: string;
  selection: string;
  selectionInactive: string;
  findMatch: string;
  findOthers: string;
  currentLine: string;
  /** `--octo-ok` / `--octo-err`: the diff tints (see `diffColors`). */
  ok: string;
  err: string;
};
const DARK_CHROME: Chrome = {
  background: "#121212",
  selection: "#ffffff2e",
  selectionInactive: "#ffffff18",
  findMatch: "#eaa83e66",
  findOthers: "#eaa83e2b",
  currentLine: "#ffffff0b",
  ok: "#70b489",
  err: "#fc6b83",
};
const CURSOR_CHROME: Chrome = {
  background: "#131211",
  selection: "#eaa83e3d",
  selectionInactive: "#eaa83e1f",
  findMatch: "#eaa83e75",
  findOthers: "#eaa83e2e",
  currentLine: "#fffaf50b",
  ok: "#4fbf7f",
  err: "#fc6b83",
};
const GROK_CHROME: Chrome = {
  background: "#131211",
  selection: "#ff7a2e40",
  selectionInactive: "#ff7a2e20",
  findMatch: "#ff7a2e78",
  findOthers: "#ff7a2e30",
  currentLine: "#ffffff0b",
  ok: "#4fbf7f",
  err: "#fc6b83",
};
const GROK_TUI_CHROME: Chrome = {
  background: "#111111",
  selection: "#9ece6a3d",
  selectionInactive: "#9ece6a1f",
  findMatch: "#9ece6a75",
  findOthers: "#9ece6a2e",
  currentLine: "#ffffff0b",
  ok: "#9ece6a",
  err: "#f7768e",
};
const CLAUDE_CHROME: Chrome = {
  background: "#151311",
  selection: "#e0806047",
  selectionInactive: "#e0806024",
  findMatch: "#e0806080",
  findOthers: "#e0806030",
  currentLine: "#ffffff0b",
  ok: "#68b87d",
  err: "#eb7a72",
};
const CODEX_CHROME: Chrome = {
  background: "#121414",
  selection: "#38b88947",
  selectionInactive: "#38b88924",
  findMatch: "#38b88980",
  findOthers: "#38b88930",
  currentLine: "#ffffff0b",
  ok: "#4cc38a",
  err: "#f07b78",
};
const OPENCODE_CHROME: Chrome = {
  background: "#121215",
  selection: "#a48cf047",
  selectionInactive: "#a48cf024",
  findMatch: "#a48cf080",
  findOthers: "#a48cf030",
  currentLine: "#ffffff0b",
  ok: "#5dc286",
  err: "#f27c85",
};
const LIGHT_CHROME: Chrome = {
  background: "#ffffff",
  selection: "#0a66e033",
  selectionInactive: "#0a66e01a",
  findMatch: "#0a66e066",
  findOthers: "#0a66e01f",
  currentLine: "#00000009",
  ok: "#17703d",
  err: "#b42a23",
};
const CHROME: Record<Theme, Chrome> = {
  dark: DARK_CHROME,
  cursor: CURSOR_CHROME,
  grok: GROK_CHROME,
  "grok-tui": GROK_TUI_CHROME,
  claude: CLAUDE_CHROME,
  codex: CODEX_CHROME,
  opencode: OPENCODE_CHROME,
  light: LIGHT_CHROME,
};

/**
 * Item 8: the diff editors (Changes, Review) use the conversation's diff tints (styles.css, `.octo-diff`): a changed line is
 * the ok / err token at 14 % / 12 % (alpha hex 24 / 1f; work-surface polish item 7: 9 % / 8 % was 1.15:1 against the editor,
 * now 1.28 / 1.21 dark, 1.23 / 1.22 light). A changed word adds the same tint again on top of its line's (Monaco stacks the
 * two), about 26 % / 23 % in all, as strong as the old 9 + 18 % and the most that keeps every syntax colour near 4.5:1
 * (code text: 7:1 and up); 28 % on top would take comments and keywords down to 3.4:1. The gutter keys stay transparent: in the inline layout Monaco paints the removed-gutter
 * colour down the old-number column of the whole hunk, inserted lines included. No borders; the overview marks are at 60 %.
 */
function diffColors(chrome: Chrome, p: Palette): Record<string, string> {
  const none = "#00000000";
  return {
    "diffEditor.insertedLineBackground": `${chrome.ok}24`,
    "diffEditor.removedLineBackground": `${chrome.err}1f`,
    "diffEditor.insertedTextBackground": `${chrome.ok}24`,
    "diffEditor.removedTextBackground": `${chrome.err}1f`,
    "diffEditorGutter.insertedLineBackground": none,
    "diffEditorGutter.removedLineBackground": none,
    "diffEditor.insertedTextBorder": none,
    "diffEditor.removedTextBorder": none,
    "diffEditor.border": p.tint("1a"),
    "diffEditor.diagonalFill": p.tint("0c"),
    "diffEditorOverview.insertedForeground": `${chrome.ok}99`,
    "diffEditorOverview.removedForeground": `${chrome.err}99`,
    "diffEditor.unchangedRegionBackground": p.raised,
    "diffEditor.unchangedRegionForeground": p.muted,
    "diffEditor.unchangedCodeBackground": none,
    "diffEditor.move.border": p.tint("33"),
    "diffEditor.moveActive.border": p.tint("60"),
  };
}

function theme(base: "vs" | "vs-dark", p: Palette, chrome: Chrome): monaco.editor.IStandaloneThemeData {
  const background = chrome.background;
  const c = (hex: string) => hex.slice(1);
  const rule = (token: string, color: string, fontStyle?: string): monaco.editor.ITokenThemeRule =>
    fontStyle === undefined ? { token, foreground: c(color) } : { token, foreground: c(color), fontStyle };
  return {
    base,
    inherit: true,
    rules: [
      rule("", p.text),
      rule("comment", p.comment, "italic"),
      rule("keyword", p.keyword),
      rule("keyword.flow", p.keyword),
      rule("keyword.json", p.number),
      rule("storage", p.keyword),
      rule("string", p.string),
      rule("string.escape", p.number),
      rule("string.key.json", p.keyword),
      rule("string.value.json", p.string),
      rule("string.link", p.link),
      rule("number", p.number),
      rule("number.json", p.number),
      rule("constant", p.number),
      rule("regexp", p.number),
      rule("type", p.type),
      rule("type.identifier", p.type),
      rule("identifier", p.text),
      rule("variable", p.text),
      rule("variable.predefined", p.strong),
      rule("predefined", p.strong),
      rule("namespace", p.text),
      rule("annotation", p.muted),
      rule("delimiter", p.muted),
      rule("delimiter.html", p.muted),
      rule("delimiter.xml", p.muted),
      rule("operator", p.muted),
      rule("tag", p.keyword),
      rule("tag.html", p.keyword),
      rule("metatag", p.muted),
      rule("attribute.name", p.number),
      rule("attribute.value", p.string),
      rule("attribute.value.number", p.number),
      rule("attribute.value.unit", p.number),
      rule("attribute.value.hex", p.number),
      rule("key", p.keyword),
      rule("emphasis", p.text, "italic"),
      rule("strong", p.strong, "bold"),
      rule("invalid", p.err),
    ],
    colors: {
      "editor.background": background,
      "editor.foreground": p.text,
      "editorGutter.background": background,
      "editorLineNumber.foreground": p.lineNumber,
      "editorLineNumber.activeForeground": p.lineNumberActive,
      "editorCursor.foreground": p.strong,
      "editor.lineHighlightBackground": chrome.currentLine,
      "editor.lineHighlightBorder": "#00000000",
      "editor.selectionBackground": chrome.selection,
      "editor.inactiveSelectionBackground": chrome.selectionInactive,
      "editor.selectionHighlightBackground": chrome.findOthers,
      "editor.wordHighlightBackground": p.tint("12"),
      "editor.wordHighlightStrongBackground": p.tint("18"),
      "editor.findMatchBackground": chrome.findMatch,
      "editor.findMatchHighlightBackground": chrome.findOthers,
      "editor.findMatchBorder": "#00000000",
      "editor.findMatchHighlightBorder": "#00000000",
      // Inline completion: the line-number tone, a step below comments so a suggestion never reads as code (styles.css
      // also keeps it upright). No `editorGhostText.border`: even a transparent one is drawn 1px each side of every token.
      "editorGhostText.foreground": p.lineNumber,
      "editor.rangeHighlightBackground": p.tint("0a"),
      "editorWhitespace.foreground": p.tint("1f"),
      "editorIndentGuide.background1": p.tint("0d"),
      "editorIndentGuide.activeBackground1": p.tint("24"),
      "editorBracketMatch.background": p.tint("12"),
      "editorBracketMatch.border": p.tint("33"),
      "editorOverviewRuler.border": "#00000000",
      // Brackets stay grey (no pair colourisation).
      ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [`editorBracketHighlight.foreground${n}`, p.muted])),
      "editorBracketHighlight.unexpectedBracket.foreground": p.err,
      // Diagnostics: squiggles in the err / warn tokens; unused code fades.
      "editorError.foreground": p.err,
      "editorWarning.foreground": p.warn,
      "editorInfo.foreground": p.muted,
      "editorHint.foreground": p.muted,
      "editorUnnecessaryCode.opacity": "#000000a0",
      "editorLink.activeForeground": p.link,
      "textLink.foreground": p.link,
      "textLink.activeForeground": p.link,
      "textCodeBlock.background": p.raised,
      "textPreformat.foreground": p.strong,
      // Widgets (hover, suggest, peek, find) use the overlay surface and the hairline of dialogs.
      "editorWidget.background": p.overlay,
      "editorWidget.foreground": p.strong,
      "editorWidget.border": p.tint("1a"),
      "editorWidget.resizeBorder": p.tint("24"),
      "editorHoverWidget.background": p.overlay,
      "editorHoverWidget.foreground": p.strong,
      "editorHoverWidget.border": p.tint("1a"),
      "editorHoverWidget.highlightForeground": p.strong,
      "editorHoverWidget.statusBarBackground": p.overlay,
      "editorSuggestWidget.background": p.overlay,
      "editorSuggestWidget.border": p.tint("1a"),
      "editorSuggestWidget.foreground": p.text,
      "editorSuggestWidget.selectedBackground": p.tint("18"),
      "editorSuggestWidget.selectedForeground": p.strong,
      "editorSuggestWidget.selectedIconForeground": p.strong,
      "editorSuggestWidget.highlightForeground": p.strong,
      "editorSuggestWidget.focusHighlightForeground": p.strong,
      "editorMarkerNavigation.background": p.overlay,
      "editorMarkerNavigationError.background": p.err,
      "editorMarkerNavigationWarning.background": p.warn,
      "peekView.border": p.tint("24"),
      "peekViewTitle.background": p.overlay,
      "peekViewTitleLabel.foreground": p.strong,
      "peekViewTitleDescription.foreground": p.muted,
      "peekViewResult.background": p.overlay,
      "peekViewResult.fileForeground": p.strong,
      "peekViewResult.lineForeground": p.muted,
      "peekViewResult.selectionBackground": p.tint("18"),
      "peekViewResult.selectionForeground": p.strong,
      "peekViewResult.matchHighlightBackground": p.tint("24"),
      "peekViewEditor.background": background,
      "peekViewEditorGutter.background": background,
      "peekViewEditor.matchHighlightBackground": p.tint("24"),
      "editorStickyScroll.background": background,
      "input.background": p.raised,
      "input.border": p.tint("1a"),
      "inputOption.activeBorder": p.tint("60"),
      focusBorder: p.tint("99"),
      "list.hoverBackground": p.tint("0c"),
      "list.hoverForeground": p.strong,
      "list.activeSelectionBackground": p.tint("18"),
      "list.activeSelectionForeground": p.strong,
      "list.inactiveSelectionBackground": p.tint("14"),
      "list.focusBackground": p.tint("18"),
      "list.focusForeground": p.strong,
      "list.focusOutline": "#00000000",
      "list.highlightForeground": p.strong,
      "list.focusHighlightForeground": p.strong,
      "menu.background": p.overlay,
      "menu.foreground": p.strong,
      "menu.selectionBackground": p.tint("14"),
      "menu.selectionForeground": p.strong,
      "menu.separatorBackground": p.tint("1a"),
      "widget.shadow": base === "vs-dark" ? "#000000b3" : "#0000001f",
      "scrollbar.shadow": "#00000000",
      // Same quiet neutral thumb as the app's scrollbars (line-strong), stronger on hover and drag;
      // its slim, rounded shape is in styles.css.
      "scrollbarSlider.background": p.tint("1f"),
      "scrollbarSlider.hoverBackground": p.tint("38"),
      "scrollbarSlider.activeBackground": p.tint("4d"),
      ...diffColors(chrome, p),
    },
  };
}

for (const name of Object.keys(CHROME) as Theme[]) {
  monaco.editor.defineTheme(`octo-${name}`, theme(name === "light" ? "vs" : "vs-dark", CODE_PALETTES[name], CHROME[name]));
}

// One palette in the app (Ctrl/Cmd+K): Monaco's own command palette (F1) is switched off for every editor.
monaco.editor.addKeybindingRule({ keybinding: monaco.KeyCode.F1, command: "-editor.action.quickCommand" });

export function themeName(mode: Theme): string {
  return `octo-${mode}`;
}

export { monaco };

/* Editor features that only exist once Monaco does: code comments and the language-server client. */
export { EditorComments } from "./editor/EditorComments";

/** Narrowed adapter so callers pass `MonacoApi` (`editor.api`) without pulling full `monaco-editor` language namespaces. */
export class LspManager extends BaseLspManager {
  constructor(options: Omit<LspManagerOptions, "monaco"> & { monaco: MonacoApi }) {
    super(options as LspManagerOptions);
  }
}

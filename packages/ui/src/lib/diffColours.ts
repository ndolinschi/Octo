import type * as Monaco from "monaco-editor";
import type { MonacoApi } from "./buffers";

/** Tokenizing the old side is one synchronous pass, so a very large file keeps Monaco's own (possibly plain) removed lines. */
const MAX_CHARS = 500_000;

/**
 * The unified diff draws removed lines once, with the tokens the old side has at that moment, and does not draw them again
 * when tokenizing ends (Monaco 0.57, diffEditorViewZones.js): they often stayed plain beside coloured added lines. Load the
 * tokenizer, tokenize the old side, then make the diff lay its view zones out again (any change of a view zone does that).
 */
export function colourRemovedLines(monaco: MonacoApi, editor: Monaco.editor.IStandaloneDiffEditor, original: Monaco.editor.ITextModel): void {
  if (original.getValueLength() > MAX_CHARS) return;
  void monaco.editor.colorize("", original.getLanguageId(), {}).then(() => {
    // Disposed: the diff shows another text by now, or is gone.
    if (original.isDisposed()) return;
    monaco.editor.colorizeModelLine(original, original.getLineCount());
    editor
      .getModifiedEditor()
      .changeViewZones((zones) => zones.removeZone(zones.addZone({ afterLineNumber: 0, heightInPx: 0, domNode: document.createElement("div") })));
  });
}

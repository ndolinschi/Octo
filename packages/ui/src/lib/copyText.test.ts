import assert from "node:assert/strict";
import test from "node:test";
import { copyText } from "./hooksMore";

test("copyText falls back to the copy command without the clipboard API, and reports when both fail", async () => {
  let works = true;
  let copied = "";
  let alerts = 0;
  const area = { style: {}, value: "", focus() {}, setSelectionRange() {}, remove() {} };
  const doc = {
    activeElement: null,
    createElement: () => area,
    body: { append() {} },
    execCommand: () => {
      if (works) copied = area.value;
      return works;
    },
  };
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
  Object.assign(globalThis, { document: doc, window: { alert: () => alerts++ } });

  assert.equal(await copyText("src/a.ts"), true);
  assert.equal(copied, "src/a.ts");
  works = false;
  assert.equal(await copyText("x"), false);
  assert.equal(alerts, 1);
});

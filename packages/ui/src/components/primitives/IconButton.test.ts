import assert from "node:assert/strict";
import test from "node:test";
import { Trash2 } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IconButton } from "./IconButton";

test("quiet IconButton uses fg-3 by default and err without fg-3 when tone=danger", () => {
  const def = renderToStaticMarkup(createElement(IconButton, { icon: Trash2, label: "Delete" }));
  assert.match(def, /\btext-fg-3\b/);
  assert.doesNotMatch(def, /\btext-err\b/);

  const danger = renderToStaticMarkup(createElement(IconButton, { icon: Trash2, label: "Delete", tone: "danger" }));
  assert.match(danger, /\btext-err\b/);
  assert.match(danger, /\bhover:text-err\b/);
  assert.doesNotMatch(danger, /\btext-fg-3\b/);
});

test("pressed quiet danger IconButton keeps text-err instead of replacing it with text-fg", () => {
  const pressedDanger = renderToStaticMarkup(createElement(IconButton, { icon: Trash2, label: "Delete", tone: "danger", pressed: true }));
  assert.match(pressedDanger, /\bbg-active\b/);
  assert.match(pressedDanger, /\btext-err\b/);
  assert.doesNotMatch(pressedDanger, /\btext-fg\b/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Switch } from "./Switch";

test("checked Switch keeps light bg-primary/bg-primary-fg and uses neutral elevated track with bright thumb in dark mode", () => {
  const on = renderToStaticMarkup(createElement(Switch, { checked: true, onChange: () => undefined, label: "Bots on" }));
  assert.match(on, /role="switch"/);
  assert.match(on, /aria-checked="true"/);
  assert.match(on, /\bbg-primary\b/);
  assert.match(on, /\bdark:bg-white\/30\b/);
  assert.match(on, /\bbg-primary-fg\b/);
  assert.match(on, /\bdark:bg-fg\b/);
  assert.match(on, /\bdisabled:opacity-35\b/);
});

test("unchecked Switch uses outlined active track and fg-2 thumb without dark ON elevation", () => {
  const off = renderToStaticMarkup(createElement(Switch, { checked: false, onChange: () => undefined, label: "Bots off" }));
  assert.match(off, /aria-checked="false"/);
  assert.match(off, /\bbg-active\b/);
  assert.match(off, /\bbg-fg-2\b/);
  assert.doesNotMatch(off, /\bdark:bg-white\/30\b/);
  assert.doesNotMatch(off, /\bdark:bg-fg\b/);
});

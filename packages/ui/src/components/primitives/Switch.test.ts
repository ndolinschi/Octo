import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Switch } from "./Switch";

test("checked Switch is a solid fill in every theme: bg-primary/bg-primary-fg in light, bg-fg track with bg-window thumb in dark (I5)", () => {
  const on = renderToStaticMarkup(createElement(Switch, { checked: true, onChange: () => undefined, label: "Bots on" }));
  assert.match(on, /role="switch"/);
  assert.match(on, /aria-checked="true"/);
  assert.match(on, /\bbg-primary\b/);
  assert.match(on, /\bdark:bg-fg\b/);
  assert.match(on, /\bbg-primary-fg\b/);
  assert.match(on, /\bdark:bg-window\b/);
  // The old translucent "on" track (too close to off in dark) is gone.
  assert.doesNotMatch(on, /dark:bg-white\/30/);
  assert.match(on, /\bdisabled:opacity-35\b/);
});

test("unchecked Switch is a solid 3:1 track with a white thumb, no outline (decision 101)", () => {
  const off = renderToStaticMarkup(createElement(Switch, { checked: false, onChange: () => undefined, label: "Bots off" }));
  assert.match(off, /aria-checked="false"/);
  assert.match(off, /\bbg-field-edge\b/);
  assert.match(off, /\bbg-white\b/);
  assert.doesNotMatch(off, /inset_0_0_0_1px/);
  assert.doesNotMatch(off, /\bdark:bg-fg\b/);
  assert.doesNotMatch(off, /\bdark:bg-window\b/);
});

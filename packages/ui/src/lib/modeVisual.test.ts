import assert from "node:assert/strict";
import test from "node:test";
import { modeAccentClass } from "./modeVisual";

test("modeAccentClass maps built-in modes", () => {
  assert.equal(modeAccentClass("default"), "octo-mode-accent-ask");
  assert.equal(modeAccentClass("accept_edits"), "octo-mode-accent-edits");
  assert.equal(modeAccentClass("plan"), "octo-mode-accent-plan");
  assert.match(modeAccentClass("mod:foo"), /mod/);
});

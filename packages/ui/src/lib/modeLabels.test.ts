import assert from "node:assert/strict";
import test from "node:test";
import { MODE_LABEL, modeChipLabel } from "./modeLabels";
import { MODES } from "./modes";

// A bot's chip must say the row that is ticked in its menu: Agent edits files, so it may not read "Ask".
test("each project mode has its own chip label, the one the menu shows", () => {
  assert.deepEqual(
    MODES.map((m) => modeChipLabel(m)),
    MODES.map((m) => MODE_LABEL[m]),
  );
  assert.equal(modeChipLabel("agent"), "Agent");
});

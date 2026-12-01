import assert from "node:assert/strict";
import test from "node:test";
import { promptSource, promptSourceCopy } from "./promptSource";

test("promptSource recognises handoff, routine, and autopilot commands", () => {
  assert.equal(promptSource("handoff"), "handoff");
  assert.equal(promptSource("routine"), "routine");
  assert.equal(promptSource("autopilot"), "autopilot");
  assert.equal(promptSource("session_report"), null);
  assert.equal(promptSource(undefined), null);
});

test("promptSourceCopy labels a handoff as from the sending bot, not the owner", () => {
  const copy = promptSourceCopy(
    "handoff",
    "Handoff from Chief of Staff — Run QA pass 6 on PR #61: capture screenshots.",
  );
  assert.equal(copy.label, "From Chief of Staff");
  assert.equal(copy.text, "Run QA pass 6 on PR #61: capture screenshots.");
});

test("promptSourceCopy labels a scheduled routine run", () => {
  const copy = promptSourceCopy("routine", "Run scheduled routine: Morning workspace brief");
  assert.equal(copy.label, "Routine");
  assert.equal(copy.text, "Morning workspace brief");
});

test("promptSourceCopy keeps Autopilot wording", () => {
  assert.deepEqual(promptSourceCopy("autopilot", "Continue."), { label: "Autopilot", text: "Continue." });
});

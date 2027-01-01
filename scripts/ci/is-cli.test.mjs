import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { isCliEntry } from "./is-cli.mjs";

test("isCliEntry matches resolved argv path", () => {
  const here = fileURLToPath(import.meta.url);
  const prev = process.argv[1];
  process.argv[1] = here;
  assert.equal(isCliEntry(import.meta.url), true);
  process.argv[1] = join(here, "..", "other.mjs");
  assert.equal(isCliEntry(import.meta.url), false);
  process.argv[1] = prev;
});
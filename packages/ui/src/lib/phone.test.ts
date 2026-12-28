import assert from "node:assert/strict";
import test from "node:test";
import { PHONE_MAX_WIDTH, PHONE_QUERY } from "./phone";

test("PHONE_QUERY starts mobile layout at 440px width and landscape coarse-pointer height", () => {
  assert.equal(PHONE_MAX_WIDTH, 440);
  const parts = PHONE_QUERY.split(",").map((s) => s.trim());
  assert.deepEqual(parts, ["(max-width: 440px)", "(max-height: 440px) and (pointer: coarse)"]);
});

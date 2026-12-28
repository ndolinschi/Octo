import assert from "node:assert/strict";
import test from "node:test";
import { detailIds } from "./useProjectDetails";

const projects = Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, updated_at: new Date(Date.UTC(2026, 0, 25 - i)).toISOString() }));

test("the open project is loaded even when 24 others are newer", () => {
  assert.equal(detailIds(projects, null).includes("p24"), false);
  assert.equal(detailIds(projects, "p24").includes("p24"), true);
  assert.equal(detailIds(projects, "p24").length, 25);
  assert.equal(detailIds(projects, "p0").length, 24);
});

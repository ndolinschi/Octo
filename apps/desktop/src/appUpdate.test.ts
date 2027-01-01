import assert from "node:assert/strict";
import test from "node:test";
import { describeUpdateError, initialUpdateState } from "./appUpdate";

test("initialUpdateState is idle", () => {
  assert.deepEqual(initialUpdateState(), { phase: "idle" });
});

test("describeUpdateError suggests GitHub when updater is unavailable", () => {
  assert.equal(describeUpdateError(new Error("updater pubkey unavailable")).includes("GitHub"), true);
  assert.equal(describeUpdateError(new Error("network")), "network");
});

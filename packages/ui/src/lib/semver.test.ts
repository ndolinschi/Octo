import assert from "node:assert/strict";
import test from "node:test";
import { isSemverNewer } from "./semver";

test("isSemverNewer orders CI patch versions", () => {
  assert.equal(isSemverNewer("0.2.43", "0.2.42"), true);
  assert.equal(isSemverNewer("0.2.42", "0.2.43"), false);
  assert.equal(isSemverNewer("0.3.1", "0.2.999"), true);
  assert.equal(isSemverNewer("v0.2.5", "0.2.4"), true);
  assert.equal(isSemverNewer("0.2.4", "0.2.4"), false);
});

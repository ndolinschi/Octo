import assert from "node:assert/strict";
import test from "node:test";
import {
  isSemverNewer,
  mainDesktopReleaseVersion,
  parseReleaseVersion,
} from "./desktop-release-version.mjs";

test("mainDesktopReleaseVersion uses run number as patch", () => {
  assert.deepEqual(mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 42 }), {
    version: "0.2.42",
    tag: "v0.2.42",
  });
});

test("mainDesktopReleaseVersion rejects invalid input", () => {
  assert.throws(() => mainDesktopReleaseVersion({ baseVersion: "0.2", runNumber: 1 }));
  assert.throws(() => mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 0 }));
});

test("release tags are plain vsemver", () => {
  const { tag } = mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 9 });
  assert.equal(tag, "v0.2.9");
  assert.equal(encodeURIComponent(tag), "v0.2.9");
});

test("parseReleaseVersion accepts v-prefixed CI tags only", () => {
  assert.equal(parseReleaseVersion("v0.2.9"), "0.2.9");
  assert.equal(parseReleaseVersion("v0.2.9+abc"), null);
});

test("isSemverNewer compares patch releases from CI", () => {
  assert.equal(isSemverNewer("0.2.43", "0.2.42"), true);
  assert.equal(isSemverNewer("0.2.42", "0.2.43"), false);
  assert.equal(isSemverNewer("0.3.1", "0.2.999"), true);
  assert.equal(isSemverNewer("v0.2.5", "0.2.4"), true);
  assert.equal(isSemverNewer("0.2.4+abc", "0.2.3+def"), true);
  assert.equal(isSemverNewer("0.2.4", "0.2.4"), false);
});
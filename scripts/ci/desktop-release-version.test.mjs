import assert from "node:assert/strict";
import test from "node:test";
import { isSemverNewer, mainDesktopReleaseVersion } from "./desktop-release-version.mjs";

test("mainDesktopReleaseVersion uses run number as patch", () => {
  assert.deepEqual(mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 42, shortSha: "abc1234" }), {
    version: "0.2.42",
    tag: "v0.2.42+abc1234",
  });
});

test("mainDesktopReleaseVersion rejects invalid input", () => {
  assert.throws(() => mainDesktopReleaseVersion({ baseVersion: "0.2", runNumber: 1, shortSha: "abcd123" }));
  assert.throws(() => mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 0, shortSha: "abcd123" }));
  assert.throws(() => mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 1, shortSha: "short" }));
});

test("release tags with +build metadata URL-encode for GitHub assets", () => {
  const { tag } = mainDesktopReleaseVersion({ baseVersion: "0.2.0", runNumber: 9, shortSha: "abc1234" });
  assert.equal(tag, "v0.2.9+abc1234");
  assert.equal(encodeURIComponent(tag), "v0.2.9%2Babc1234");
});

test("isSemverNewer compares patch releases from CI", () => {
  assert.equal(isSemverNewer("0.2.43", "0.2.42"), true);
  assert.equal(isSemverNewer("0.2.42", "0.2.43"), false);
  assert.equal(isSemverNewer("0.3.1", "0.2.999"), true);
  assert.equal(isSemverNewer("v0.2.5", "0.2.4"), true);
  assert.equal(isSemverNewer("0.2.4+abc", "0.2.3+def"), true);
  assert.equal(isSemverNewer("0.2.4", "0.2.4"), false);
});
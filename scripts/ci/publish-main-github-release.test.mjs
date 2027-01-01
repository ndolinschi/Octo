import assert from "node:assert/strict";
import test from "node:test";
import { isNewestReleaseVersion } from "./desktop-release-version.mjs";

test("isNewestReleaseVersion blocks late publish of an older build", () => {
  const tags = ["v0.2.99", "v0.2.40", "v0.2.0"];
  assert.equal(isNewestReleaseVersion("0.2.50", tags), false);
  assert.equal(isNewestReleaseVersion("0.2.100", tags), true);
});
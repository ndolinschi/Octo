import assert from "node:assert/strict";
import test from "node:test";
import { controlsPadding, controlsWidth, IOS_CONTROLS_WIDTH, ROW_HEIGHT } from "./chrome";

test("no centre line, or the row's own, adds no padding", () => {
  assert.deepEqual(controlsPadding(undefined), { top: 0, bottom: 0 });
  assert.deepEqual(controlsPadding(ROW_HEIGHT / 2), { top: 0, bottom: 0 });
  assert.deepEqual(controlsPadding(Number.NaN), { top: 0, bottom: 0 });
});

test("a centre below the row's middle pads the top by twice the shift, above it the bottom", () => {
  assert.deepEqual(controlsPadding(23), { top: 6, bottom: 0 });
  assert.deepEqual(controlsPadding(14), { top: 0, bottom: 12 });
});

test("the shift stays inside the row", () => {
  assert.deepEqual(controlsPadding(500), { top: 20, bottom: 0 });
  assert.deepEqual(controlsPadding(-500), { top: 0, bottom: 20 });
});

test("the first strip starts after the inset (at least the panel inset) and the three window buttons", () => {
  assert.equal(controlsWidth(0), 8 + 92 + 16);
  assert.equal(controlsWidth(78), 78 + 92 + 16);
});

test("iOS reserves a compact single-button inset for the sidebar toggle", () => {
  assert.equal(IOS_CONTROLS_WIDTH, 56);
});

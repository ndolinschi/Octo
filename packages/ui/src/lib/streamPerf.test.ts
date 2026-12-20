import assert from "node:assert/strict";
import test from "node:test";
import { streamBenchPayload } from "./streamBenchPayload";

test("streamBenchPayload rejects non-positive token counts", () => {
  assert.throws(
    () => streamBenchPayload(0),
    (e: unknown) => e instanceof RangeError,
  );
  assert.throws(
    () => streamBenchPayload(1.5),
    (e: unknown) => e instanceof RangeError,
  );
});

test("streamBenchPayload includes table and fenced code before target length", () => {
  const text = streamBenchPayload(200);
  assert.ok(text.includes("| Col |"));
  assert.ok(text.includes("```typescript"));
  assert.ok(text.length <= 200 * 4);
  assert.ok(text.length >= 200 * 4 - 200);
});

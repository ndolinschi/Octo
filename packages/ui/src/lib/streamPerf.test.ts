import assert from "node:assert/strict";
import test from "node:test";
import { streamBenchPayload } from "./streamBenchPayload";

test("streamBenchPayload includes table and fenced code before target length", () => {
  const text = streamBenchPayload(200);
  assert.ok(text.includes("| Col |"));
  assert.ok(text.includes("```typescript"));
  assert.ok(text.length <= 200 * 4);
  assert.ok(text.length >= 200 * 4 - 200);
});

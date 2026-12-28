import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChunkErrorBoundary } from "./ChunkErrorBoundary";

test("ChunkErrorBoundary renders children without a wrapper element", () => {
  const html = renderToStaticMarkup(createElement(ChunkErrorBoundary, { children: createElement("span", null, "ok") }));
  assert.equal(html, "<span>ok</span>");
});

test("ChunkErrorBoundary shows Reload (not Retry) after an error", () => {
  const derived = ChunkErrorBoundary.getDerivedStateFromError(new Error("chunk failed"));
  assert.equal(derived.error?.message, "chunk failed");
  const boundary = new ChunkErrorBoundary({ children: null });
  boundary.state = { error: new Error("chunk failed") };
  const html = renderToStaticMarkup(boundary.render());
  assert.match(html, /Reload/);
  assert.doesNotMatch(html, />\s*Retry\s*</);
});

test("ChunkErrorBoundary with fallback null renders nothing on error", () => {
  const boundary = new ChunkErrorBoundary({ children: createElement("span"), fallback: null });
  boundary.state = { error: new Error("offline") };
  assert.equal(boundary.render(), null);
});

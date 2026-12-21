import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import { ToolFailure } from "./parts";

test("ToolFailure renders without role=alert by default", () => {
  const html = renderToStaticMarkup(createElement(ToolFailure, { children: "Permission denied" }));
  assert.doesNotMatch(html, /role="alert"/);
});

test("ToolFailure uses role=alert when live is true", () => {
  const html = renderToStaticMarkup(createElement(ToolFailure, { children: "Permission denied", live: true }));
  assert.match(html, /role="alert"/);
});

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DialogFrame } from "./Dialog";

test("DialogFrame applies fade-y unconditionally on the scrollable body", () => {
  const formHtml = renderToStaticMarkup(
    createElement(DialogFrame, {
      title: "New bot",
      state: "open",
      onClose: () => undefined,
      footer: createElement("button", null, "Create bot"),
      children: createElement("p", null, "Form body"),
    }),
  );
  const bodyTag = /<div data-dialog-body="true"[^>]*>/.exec(formHtml)?.[0] ?? "";
  assert.match(bodyTag, /\bfade-y\b/);
  assert.match(bodyTag, /\bpb-4\b/);
  assert.doesNotMatch(bodyTag, /\bpb-3\b/);

  const readingHtml = renderToStaticMarkup(
    createElement(DialogFrame, {
      title: "Keyboard shortcuts",
      state: "open",
      reading: true,
      onClose: () => undefined,
      children: createElement("p", null, "Shortcuts"),
    }),
  );
  const readingBodyTag = /<div data-dialog-body="true"[^>]*>/.exec(readingHtml)?.[0] ?? "";
  assert.match(readingBodyTag, /\bfade-y\b/);
  assert.match(readingBodyTag, /\bpb-6\b/);

  const noFooterHtml = renderToStaticMarkup(
    createElement(DialogFrame, {
      title: "Info",
      state: "open",
      onClose: () => undefined,
      children: createElement("p", null, "Info"),
    }),
  );
  const noFooterBodyTag = /<div data-dialog-body="true"[^>]*>/.exec(noFooterHtml)?.[0] ?? "";
  assert.match(noFooterBodyTag, /\bfade-y\b/);
  assert.match(noFooterBodyTag, /\bpb-4\b/);
  assert.match(noFooterBodyTag, /\bsm:pb-5\b/);
});

test("DialogFrame centers heading with the 44px close button on phone while preserving desktop alignment", () => {
  const html = renderToStaticMarkup(
    createElement(DialogFrame, {
      title: "New bot",
      state: "open",
      onClose: () => undefined,
      children: createElement("p", null, "Body"),
    }),
  );
  assert.match(html, /\bphone:py-2\b/);
  assert.match(html, /\bpt-0\.5\b[^>]*\bphone:pt-0\b/);
  const h2Tag = /<h2[^>]*>/.exec(html)?.[0] ?? "";
  assert.match(h2Tag, /\bphone:flex\b/);
  assert.match(h2Tag, /\bphone:min-h-ctl-lg\b/);
  assert.match(h2Tag, /\bphone:items-center\b/);
  const closeBtnTag = /<button[^>]*aria-label="Close"[^>]*>/.exec(html)?.[0] ?? "";
  const closeClasses = new Set((/class="([^"]*)"/.exec(closeBtnTag)?.[1] ?? "").split(/\s+/));
  assert.ok(closeClasses.has("-mt-0.5"));
  assert.ok(closeClasses.has("-mr-1.5"));
  assert.ok(closeClasses.has("phone:mt-0"));
  assert.ok(closeClasses.has("phone:-mr-2"));
});

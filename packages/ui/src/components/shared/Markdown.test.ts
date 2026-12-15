import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "./Markdown";

const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

test("a remote image in an agent's text is not fetched: a placeholder names it and its host (security review 4b)", () => {
  const out = html("Here: ![the chart](https://evil.example/x.png?d=SECRET) and `//cdn.example/y.png`: ![y](//cdn.example/y.png)");
  assert.doesNotMatch(out, /<img/);
  assert.doesNotMatch(out, /SECRET/);
  assert.match(out, /the chart/);
  assert.match(out, /evil\.example/);
  assert.match(out, /cdn\.example/);
  assert.match(out, /Load image/);
});

test("a local path still renders as an image", () => {
  assert.match(html("![d](docs/d.png)"), /<img[^>]*src="docs\/d.png"/);
  // react-markdown drops a data: URL before the component sees it (as before): its alt text shows, nothing loads.
  const out = html("![dot](data:image/png;base64,iVBORw0KGgo=)");
  assert.doesNotMatch(out, /<img/);
  assert.match(out, /dot/);
});

test("other schemes never load", () => {
  const out = html("![x](file:///etc/passwd) ![y](javascript:alert(1))");
  assert.doesNotMatch(out, /<img/);
});

test("mermaid blocks render an SSR-safe fallback without touching DOM globals", () => {
  const out = html("```mermaid\ngraph TD\n  A --> B\n```");
  assert.match(out, /octo-code-surface/);
  assert.match(out, />mermaid</);
  assert.match(out, /graph TD/);
  assert.doesNotMatch(out, /Waiting for diagram/);
});

test("streaming mermaid blocks render source with a quiet waiting status", () => {
  const out = renderToStaticMarkup(createElement(Markdown, { text: "```mermaid\ngraph TD\n  A -->", streaming: true }));
  assert.match(out, />mermaid</);
  assert.match(out, /Waiting for diagram…/);
  assert.match(out, /graph TD/);
});

test("streaming unclosed code fence renders plain pre/code block without waiting diagram label", () => {
  const out = renderToStaticMarkup(createElement(Markdown, { text: "Intro\n\n```ts\nconst answer = 42;\nconsole.log(answer)", streaming: true }));
  assert.match(out, /octo-code-surface/);
  assert.match(out, />ts</);
  assert.match(out, /const answer = 42;/);
  assert.doesNotMatch(out, /Waiting for diagram/);
});

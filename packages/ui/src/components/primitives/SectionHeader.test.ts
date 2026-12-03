import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SectionHeader } from "./SectionHeader";

const html = (props: Parameters<typeof SectionHeader>[0]) => renderToStaticMarkup(createElement(SectionHeader, props));

test("sidebar line renders data-side-caption with 24px height, 8px left / 4px right inset, and no negative vertical overhang", () => {
  const out = html({
    line: "sidebar",
    aside: createElement("button", { type: "button" }, "+"),
    children: "Sessions",
  });
  assert.match(out, /data-side-caption=""/);
  assert.match(out, /\bh-ctl-xs\b/);
  assert.match(out, /\bpr-1\b/);
  assert.match(out, /\bpl-2\b/);
  assert.doesNotMatch(out, /-my-0\.5/);
  assert.match(out, /<h2[^>]*>Sessions<\/h2>/);
  assert.match(out, /<button type="button">\+<\/button>/);
});

test("tight and default lines keep their existing caption geometry and heading tags", () => {
  const tight = html({ line: "tight", inset: true, as: "h3", children: "Details" });
  assert.doesNotMatch(tight, /data-side-caption/);
  assert.match(tight, /\bh-5\b/);
  assert.match(tight, /\bpx-2\b/);
  assert.match(tight, /<h3[^>]*>Details<\/h3>/);

  const plain = html({ level: "title", children: "Overview" });
  assert.match(plain, /\bmin-h-ctl-sm\b/);
  assert.match(plain, /\btext-heading\b/);
});

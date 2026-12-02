import assert from "node:assert/strict";
import test from "node:test";
import {
  createMermaidCache,
  cssColorToHex,
  extractSvgDimensions,
  formatMermaidError,
  mermaidCacheKey,
  prepareStandaloneSvg,
  sanitizeMermaidSvg,
  scopeSvgIds,
} from "./mermaidRuntime";

test("sanitizeMermaidSvg strips scripts, event handlers, javascript URIs, and external resource loads", () => {
  const dirty = [
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" onclick=\'evil()\'>',
    "<style>",
    '@import url("https://evil.example/inject.css");',
    ".node { fill: url(#grad1); background-image: url(https://evil.example/pixel.png); }",
    ".other { background: url('//cdn.evil.example/bg.svg'); }",
    "</style>",
    '<defs><marker id="arrowhead"><path d="M0,0 L10,5 L0,10 Z"/></marker></defs>',
    "<script>alert('xss')</script>",
    '<SCRIPT src="https://evil.example/x.js"/>',
    '<iframe src="https://evil.example/frame"></iframe>',
    "<g onmouseover=alert(2)>",
    '<a href="javascript:alert(3)" xlink:href="&#106;avascript:alert(4)"><text>Click</text></a>',
    '<image href="https://evil.example/track.png" xlink:href="http://evil.example/track2.png" width="10" height="10"/>',
    '<use href="https://evil.example/sprite.svg#icon"/>',
    '<use href="#local-icon"/>',
    '<rect style="background: url(https://evil.example/bg.png); fill: url(#grad1);" width="20" height="20"/>',
    '<path d="M0 0 L10 10" marker-end="url(#arrowhead)" stroke="currentColor"/>',
    "<text>Docs: https://example.com and onload=true</text>",
    "</g>",
    "</svg>",
  ].join("\n");

  const clean = sanitizeMermaidSvg(dirty);

  // Dangerous constructs are gone.
  assert.doesNotMatch(clean, /<script/i);
  assert.doesNotMatch(clean, /<iframe/i);
  assert.doesNotMatch(clean, /<svg[^>]*\bonload\s*=/i);
  assert.doesNotMatch(clean, /alert\(1\)/);
  assert.doesNotMatch(clean, /\bonclick\s*=/i);
  assert.doesNotMatch(clean, /\bonmouseover\s*=/i);
  assert.doesNotMatch(clean, /javascript:/i);
  assert.doesNotMatch(clean, /&#106;avascript:/i);
  assert.doesNotMatch(clean, /@import/i);
  assert.doesNotMatch(clean, /evil\.example/i);

  // Legitimate SVG elements, internal refs, and label text survive intact.
  assert.match(clean, /<path d="M0 0 L10 10" marker-end="url\(#arrowhead\)" stroke="currentColor"\/>/);
  assert.match(clean, /fill: url\(#grad1\)/);
  assert.match(clean, /<use href="#local-icon"\/>/);
  assert.match(clean, /<text>Docs: https:\/\/example\.com and onload=true<\/text>/);
});

test("sanitizeMermaidSvg strips protocol-relative and obfuscated URIs on image/use/style", () => {
  const dirty =
    '<svg><image href="//evil.example/p.png"/><use xlink:href="http://evil.example/s.svg#a"/><a href="java&#x09;script:alert(1)">x</a><g style="background:url(//evil.example/a.png)"></g></svg>';
  const clean = sanitizeMermaidSvg(dirty);
  assert.doesNotMatch(clean, /evil\.example/);
  assert.doesNotMatch(clean, /script:/i);
  assert.match(clean, /background:none/);
});

test("sanitizeMermaidSvg strips foreignObject, animate, set, and data:image/svg+xml URIs", () => {
  const dirty = [
    '<svg xmlns="http://www.w3.org/2000/svg">',
    '<foreignObject width="100" height="50"><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></div></foreignObject>',
    '<foreignObject width="10" height="10"/>',
    '<animate attributeName="href" to="javascript:alert(1)" />',
    '<animate attributeName="x" from="0" to="10"></animate>',
    '<set attributeName="onbegin" to="alert(2)"/>',
    '<set attributeName="href" to="javascript:alert(3)"></set>',
    '<a href="data:image/svg+xml,<svg onload=alert(4)>"><text>Bad link</text></a>',
    '<a xlink:href="data&#58;image/svg+xml;base64,PHN2Zy8+"><text>Obfuscated</text></a>',
    '<g style="background:url(data:image/svg+xml,<svg/>)"><text>Safe label</text></g>',
    "</svg>",
  ].join("\n");

  const clean = sanitizeMermaidSvg(dirty);
  assert.doesNotMatch(clean, /foreignobject/i);
  assert.doesNotMatch(clean, /<animate\b/i);
  assert.doesNotMatch(clean, /<set\b/i);
  assert.doesNotMatch(clean, /data:image\/svg\+xml/i);
  assert.doesNotMatch(clean, /data&#58;image\/svg\+xml/i);
  assert.doesNotMatch(clean, /alert\(/);
  assert.match(clean, /<text>Safe label<\/text>/);
  assert.match(clean, /background:none/);
});

test("cssColorToHex normalizes hex, rgb/rgba, CSS Color 4 space syntax, percentages, and fallbacks", () => {
  assert.equal(cssColorToHex("#abc"), "#aabbcc");
  assert.equal(cssColorToHex("#1a2B3c"), "#1a2b3c");
  assert.equal(cssColorToHex("#1a2b3c80"), "#1a2b3c");
  assert.equal(cssColorToHex("rgb(255, 0, 128)"), "#ff0080");
  assert.equal(cssColorToHex("rgba(10, 20, 30, 0.5)"), "#0a141e");
  assert.equal(cssColorToHex("rgb(255 128 64)"), "#ff8040");
  assert.equal(cssColorToHex("rgb(255 128 64 / 0.5)"), "#ff8040");
  assert.equal(cssColorToHex("rgb(255 128 64 / 50%)"), "#ff8040");
  assert.equal(cssColorToHex("rgb(100%, 50%, 0%)"), "#ff8000");

  // Translucent token composited against a dark backdrop (#1d1d1d = rgb(29, 29, 29)):
  // 255 * 0.14 + 29 * 0.86 = 60.64 -> 61 -> 0x3d
  assert.equal(cssColorToHex("rgb(255 255 255 / 0.14)", "#888888", "#1d1d1d"), "#3d3d3d");

  // Fallbacks for unparseable / unresolved values.
  assert.equal(cssColorToHex("var(--octo-fg)", "#123456"), "#123456");
  assert.equal(cssColorToHex("", "#abcdef"), "#abcdef");
  assert.equal(cssColorToHex("not-a-color", "#654321"), "#654321");
  assert.equal(cssColorToHex("transparent", "#111111"), "#111111");
  assert.equal(cssColorToHex("transparent", "#111111", "#222222"), "#222222");
});

test("createMermaidCache enforces LRU capacity and promotes accessed entries", () => {
  const cache = createMermaidCache(2);
  cache.set("a", "<svg>a</svg>");
  cache.set("b", "<svg>b</svg>");
  assert.equal(cache.size, 2);

  // Accessing "a" makes "b" the least recently used entry.
  assert.equal(cache.get("a"), "<svg>a</svg>");
  cache.set("c", "<svg>c</svg>");

  assert.equal(cache.size, 2);
  assert.equal(cache.has("b"), false);
  assert.equal(cache.get("a"), "<svg>a</svg>");
  assert.equal(cache.get("c"), "<svg>c</svg>");

  // Overwriting an existing key keeps size bounded and refreshes recency.
  cache.set("a", "<svg>a2</svg>");
  cache.set("d", "<svg>d</svg>");
  assert.equal(cache.size, 2);
  assert.equal(cache.has("c"), false);
  assert.equal(cache.get("a"), "<svg>a2</svg>");
  assert.equal(cache.get("d"), "<svg>d</svg>");

  cache.clear();
  assert.equal(cache.size, 0);
});

test("mermaidCacheKey separates themeKey and code without collisions", () => {
  assert.notEqual(mermaidCacheKey("a:b", "c"), mermaidCacheKey("a", "b:c"));
  assert.equal(mermaidCacheKey("dark", "graph TD; A-->B"), mermaidCacheKey("dark", "graph TD; A-->B"));
});

test("scopeSvgIds rewrites element IDs and references without corrupting hex colors", () => {
  const svg =
    '<svg id="m1"><style>#m1 .node{fill:#ffffff;stroke:#123456;}</style><defs><marker id="arr"/></defs><path marker-end="url(#arr)"/><use href="#arr"/></svg>';
  const scoped = scopeSvgIds(svg, "modal");
  assert.match(scoped, /id="m1-modal"/);
  assert.match(scoped, /id="arr-modal"/);
  assert.match(scoped, /#m1-modal \.node/);
  assert.match(scoped, /fill:#ffffff;stroke:#123456;/);
  assert.match(scoped, /marker-end="url\(#arr-modal\)"/);
  assert.match(scoped, /href="#arr-modal"/);
});

test("formatMermaidError compacts multiline syntax errors", () => {
  assert.equal(formatMermaidError(new Error("Parse error on line 2:\nExpecting 'EOF'\n  at parser.js:12")), "Parse error on line 2: Expecting 'EOF'");
  assert.equal(formatMermaidError(""), "Invalid Mermaid diagram syntax.");
});

test("extractSvgDimensions reads viewBox first, then width/height, then defaults", () => {
  assert.deepEqual(extractSvgDimensions('<svg viewBox="-8 -8 1240.4 612.1" width="100%" style="max-width: 1240px;"></svg>'), {
    width: 1241,
    height: 613,
  });
  assert.deepEqual(extractSvgDimensions('<svg width="420px" height="210"></svg>'), { width: 420, height: 210 });
  assert.deepEqual(extractSvgDimensions("<svg></svg>"), { width: 800, height: 450 });
});

test("prepareStandaloneSvg adds xmlns, strips max-width style, and stamps numeric dimensions", () => {
  const input = '<svg id="m1" width="100%" style="max-width: 900px; background-color: #111;" viewBox="0 0 900 400"><g/></svg>';
  const out = prepareStandaloneSvg(input, 900, 400);
  assert.match(out, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /width="900"/);
  assert.match(out, /height="400"/);
  assert.match(out, /preserveAspectRatio="xMidYMid meet"/);
  assert.doesNotMatch(out, /max-width/);
  assert.match(out, /background-color: #111/);
});

test("createMermaidCache invokes onEvict when entries are evicted, overwritten, or cleared", () => {
  const evicted: string[] = [];
  const cache = createMermaidCache(2, (v) => evicted.push(v));
  cache.set("a", "blob:1");
  cache.set("b", "blob:2");
  cache.set("c", "blob:3");
  assert.deepEqual(evicted, ["blob:1"]);
  cache.set("b", "blob:2b");
  assert.deepEqual(evicted, ["blob:1", "blob:2"]);
  cache.clear();
  assert.deepEqual(evicted, ["blob:1", "blob:2", "blob:3", "blob:2b"]);
});

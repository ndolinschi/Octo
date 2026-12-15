import assert from "node:assert/strict";
import test from "node:test";
import { parseStreamingFence, splitMarkdownSections, splitStableMarkdown } from "./markdownSplit";

test("splitStableMarkdown keeps single-block text in tail", () => {
  assert.deepEqual(splitStableMarkdown("Hello world\nline two"), { stable: [], tail: "Hello world\nline two" });
});

test("splitStableMarkdown splits completed paragraphs while keeping 1:1 concatenation", () => {
  const input = "First paragraph.\n\nSecond paragraph.\n\nThird streaming";
  const { stable, tail } = splitStableMarkdown(input);
  assert.deepEqual(stable, ["First paragraph.\n\n", "Second paragraph.\n\n"]);
  assert.equal(tail, "Third streaming");
  assert.equal([...stable, tail].join(""), input);
});

test("splitStableMarkdown never splits inside an open fenced code block", () => {
  const input = "Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n";
  const { stable, tail } = splitStableMarkdown(input);
  assert.deepEqual(stable, ["Intro paragraph.\n\n"]);
  assert.equal(tail, "```ts\nconst a = 1;\n\nconst b = 2;\n");
  assert.equal([...stable, tail].join(""), input);
});

test("splitStableMarkdown keeps multi-paragraph lists/blockquotes intact", () => {
  const input = "Intro\n\n- first item\n\n- second item\n\nAfter list";
  const { stable, tail } = splitStableMarkdown(input);
  assert.equal([...stable, tail].join(""), input);
  assert.ok(!stable.some((chunk) => chunk.endsWith("- first item\n\n") && tail.startsWith("- second item")));
});

test("splitMarkdownSections skips short docs and docs with reference link definitions", () => {
  assert.equal(splitMarkdownSections("Short doc.\n\nSecond paragraph."), null);
  const withRef = `${"Paragraph text. ".repeat(120)}\n\n## Section\n\nSee [docs][ref].\n\n[ref]: https://example.com\n`;
  assert.equal(splitMarkdownSections(withRef, 400), null);
});

test("splitMarkdownSections groups long documents at headings while preserving 1:1 text", () => {
  const para = "Long paragraph content for section testing. ".repeat(12);
  const input = `# Title\n\n${para}\n\n## Second\n\n${para}\n\n## Third\n\n${para}\n`;
  const sections = splitMarkdownSections(input, 400);
  assert.ok(sections && sections.length >= 2);
  assert.equal(sections.join(""), input);
  assert.ok(sections.slice(1).some((s) => s.startsWith("## ")));
});

function referenceSplitStableMarkdown(text: string): { stable: string[]; tail: string } {
  const cont = /^\s*(?:[-*+]|\d+[.)]|>|\||={2,}|-{2,}| {4}|\t)/;
  if (!text.includes("\n\n")) return { stable: [], tail: text };
  const stable: string[] = [];
  let blockStart = 0;
  let pos = 0;
  let fence: string | null = null;
  let lastNonEmpty = "";
  let inBlankRun = false;
  let splitCandidate = -1;

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl < 0 ? text.length : nl + 1;
    const line = (nl < 0 ? text.slice(pos) : text.slice(pos, nl)).replace(/\r$/, "");

    const wasInFence = fence !== null;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    const marker = fenceMatch?.[1];
    if (fenceMatch && marker) {
      if (fence === null) fence = marker;
      else if (marker.startsWith(fence.charAt(0)) && marker.length >= fence.length && line.slice(fenceMatch[0].length).trim() === "") fence = null;
    }

    if (!wasInFence && fence === null && line.trim() === "") {
      if (!inBlankRun && lastNonEmpty !== "" && !cont.test(lastNonEmpty)) splitCandidate = end;
      else if (splitCandidate >= 0) splitCandidate = end;
      inBlankRun = true;
    } else {
      if (inBlankRun && splitCandidate > blockStart && !wasInFence && !cont.test(line)) {
        stable.push(text.slice(blockStart, splitCandidate));
        blockStart = splitCandidate;
      }
      inBlankRun = false;
      splitCandidate = -1;
      if (line.trim() !== "") lastNonEmpty = line;
    }
    pos = end;
  }

  return { stable, tail: text.slice(blockStart) };
}

test("splitStableMarkdown incremental cache preserves exact 1:1 equivalence across tricky streaming inputs", () => {
  const docs = [
    // CRLF + mixed fences + blank lines with spaces
    "Intro line\r\n\r\n   \r\n```ts\r\nconst x = 1;\r\n\r\n```\r\n\r\nAfter fence\r\n\r\n~~~md\r\n```not closing\r\n~~~\r\n\r\nEnd.",
    // Lists, blockquotes, setext headings, indented code, tables
    "Lead\n\n- item 1\n\n- item 2\n\n> quote 1\n\n> quote 2\n\nTitle\n\n---\n\n| a | b |\n\n| 1 | 2 |\n\nFinal",
    // Blank line with spaces before \n\n triggers later
    "Line 1\n   \nLine 2\n\nLine 3\n\nLine 4",
    // Leading fence closed with extra trailing spaces
    "Para 1\n\n   ````js\n\ncode\n\n   ````   \n\nPara 2\n\nPara 3",
  ];
  for (const doc of docs) {
    for (let end = 1; end <= doc.length; end++) {
      const slice = doc.slice(0, end);
      assert.deepEqual(splitStableMarkdown(slice), referenceSplitStableMarkdown(slice), `mismatch at ${end} in ${JSON.stringify(doc.slice(0, 30))}`);
    }
  }
});

test("splitStableMarkdown handles interleaved streams, edits, and caller array mutation safely", () => {
  const streamA = "Alpha one.\n\nAlpha two.\n\nAlpha three.";
  const streamB = "Beta one.\n\nBeta two.\n\nBeta three.";
  for (let p = 1; p <= Math.max(streamA.length, streamB.length); p += 3) {
    const a = streamA.slice(0, p);
    const b = streamB.slice(0, p);
    assert.deepEqual(splitStableMarkdown(a), referenceSplitStableMarkdown(a));
    assert.deepEqual(splitStableMarkdown(b), referenceSplitStableMarkdown(b));
  }
  const res = splitStableMarkdown(streamA);
  res.stable.push("MUTATED");
  assert.deepEqual(splitStableMarkdown(streamA), referenceSplitStableMarkdown(streamA));
  const edited = "Alpha ONE!\n\nAlpha two.\n\nAlpha three.";
  assert.deepEqual(splitStableMarkdown(edited), referenceSplitStableMarkdown(edited));
});

test("parseStreamingFence extracts unclosed code fence and returns null once closed", () => {
  assert.equal(parseStreamingFence("plain paragraph"), null);
  assert.equal(parseStreamingFence("```ts"), null, "wait until opening fence line finishes");
  assert.equal(parseStreamingFence("```foo```"), null, "inline backtick code span is not a fence");
  assert.deepEqual(parseStreamingFence("```mermaid\ngraph TD\n  A -->"), { lang: "mermaid", code: "graph TD\n  A -->" });
  assert.deepEqual(parseStreamingFence('   ~~~ts title="x"\nconst a = 1;\n'), { lang: "ts", code: "const a = 1;" });
  assert.equal(parseStreamingFence("```ts\nconst a = 1;\n```"), null, "closed fence falls back to Markdown");
});

test("splitStableMarkdown scales linearly on 50 KB streamed responses", () => {
  const blocks: string[] = [];
  for (let i = 0; i < 850; i++) blocks.push(`Paragraph ${i}: some streaming markdown prose with \`code\` and words.\n\n`);
  const doc = blocks.join("");
  assert.ok(doc.length > 50_000);
  const t0 = performance.now();
  for (let i = 64; i <= doc.length; i += 64) {
    splitStableMarkdown(doc.slice(0, i));
  }
  const last = splitStableMarkdown(doc);
  const elapsedMs = performance.now() - t0;
  assert.equal([...last.stable, last.tail].join(""), doc);
  assert.ok(elapsedMs < 250, `expected <250ms for 50KB streaming split, got ${elapsedMs.toFixed(2)}ms`);
});

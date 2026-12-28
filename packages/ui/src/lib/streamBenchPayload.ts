/** Markdown stress payload: tables, fenced code, and prose blocks (≈4 chars per synthetic token). */
export function streamBenchPayload(tokens: number): string {
  if (!Number.isInteger(tokens) || tokens <= 0) {
    throw new RangeError(`streamBenchPayload: tokens must be a positive integer (got ${tokens})`);
  }
  let out = "# Streaming throughput\n\n";
  let i = 0;
  while (out.length < tokens * 4) {
    const block = i % 5;
    if (block === 0) {
      out += `Paragraph ${i}: the harness streams assistant text token by token with **markdown** and \`inline code\`.\n\n`;
    } else if (block === 1) {
      out += "| Col | Value | Unit |\n| --- | ---: | --- |\n";
      for (let r = 0; r < 4; r++) out += `| row ${i + r} | ${(i + r) * 1.25} | ms |\n`;
      out += "\n";
    } else if (block === 2) {
      out += "```typescript\n";
      out += `export function handler_${i}(req: Request): Response {\n`;
      out += `  const id = req.headers.get("x-id") ?? String(${i});\n`;
      out += `  return new Response(JSON.stringify({ ok: true, id }), { status: 200 });\n`;
      out += "}\n```\n\n";
    } else if (block === 3) {
      out += "- first item\n- second item\n- third item with a longer explanation\n\n";
    } else {
      out += `> Quote block ${i} ends a cycle before the next table or fence.\n\n`;
    }
    i += 1;
  }
  return out.slice(0, tokens * 4);
}

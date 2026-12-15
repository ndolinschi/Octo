// Vite plugin `octo:mermaid-trim`: Mermaid 12's `registerDefaultLayoutLoaders` unconditionally registers both
// `elk` (`elkjs`, 1.50 MB raw / 468 kB gzip) and `cose-bilkent` (81 kB) layout loaders in its layout chunk.
// Mermaid's own comment in that chunk notes that its tiny build excludes them and `getRegisteredLayoutAlgorithm`
// automatically falls back to `dagre` for any diagram requesting an ELK layout (`flowchart-elk`, `layout: elk`).
// Stripping both dynamic imports keeps standard diagrams (including `pie` and `gitGraph`) intact while removing
// ~1.58 MB raw per build (desktop + web). Fails loudly if a Mermaid upgrade changes the chunk shape.

const LAYOUT_CHUNK_RE = /\/mermaid\/dist\/chunks\/mermaid\.core\/chunk-[^/]+\.mjs$/;
const ELK_LOADER_FN_RE = /var elkLayoutLoaders\s*=\s*\/\*[\s\S]*?,\s*"elkLayoutLoaders"\s*\);/;
const LARGE_FEATURES_SPREAD_RE = /\.\.\.true\s*\?\s*\[\s*\{[\s\S]*?name:\s*"cose-bilkent"[\s\S]*?\.\.\.elkLayoutLoaders\(\)\s*\]\s*:\s*\[\]/;

/**
 * Strips `elkLayoutLoaders` and `cose-bilkent` dynamic imports from Mermaid's layout-loader chunk so Rolldown
 * never bundles `elk-*.mjs` (elkjs) or `cose-bilkent-*.mjs`. Throws loudly if Mermaid's chunk format changes.
 */
export function trimMermaidLayoutChunk(code) {
  if (!ELK_LOADER_FN_RE.test(code)) {
    throw new Error("octo:mermaid-trim: expected `elkLayoutLoaders` definition in Mermaid layout chunk; update scripts/mermaid-trim.mjs for this Mermaid version.");
  }
  if (!LARGE_FEATURES_SPREAD_RE.test(code)) {
    throw new Error("octo:mermaid-trim: expected `cose-bilkent` + `elkLayoutLoaders()` registration block in Mermaid layout chunk; update scripts/mermaid-trim.mjs.");
  }
  const trimmed = code
    .replace(ELK_LOADER_FN_RE, 'var elkLayoutLoaders = () => [];')
    .replace(LARGE_FEATURES_SPREAD_RE, "...[]");
  if (/import\(["']\.\/(?:elk|cose-bilkent)-[^"']+\.mjs["']\)/.test(trimmed)) {
    throw new Error("octo:mermaid-trim: unexpected remaining elk or cose-bilkent dynamic import after transform.");
  }
  return trimmed;
}

export function mermaidTrim() {
  return {
    name: "octo:mermaid-trim",
    enforce: "pre",
    transform(code, id) {
      const normalized = id.split("?")[0].replace(/\\/g, "/");
      if (!LAYOUT_CHUNK_RE.test(normalized)) return null;
      if (!code.includes("registerDefaultLayoutLoaders") || !code.includes("elkLayoutLoaders")) return null;
      return { code: trimMermaidLayoutChunk(code), map: null };
    },
  };
}

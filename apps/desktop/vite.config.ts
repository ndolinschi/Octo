import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { mermaidTrim } from "../../scripts/mermaid-trim.mjs";
import { vscodeIconsSubset } from "../../scripts/vscode-icons-subset.mjs";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
// @ts-expect-error set by Tauri during mobile dev
const host = process.env.TAURI_DEV_HOST as string | undefined;

// `scripts/dev.sh` moves the dev server when 1420 is busy; `tauri dev` always uses the default (its devUrl).
// @ts-expect-error node globals are not typed in this project
const uiPort = Number(process.env.OCTO_DEV_UI_PORT) || 1420;

/**
 * The chunks the page loads at start (the entry and everything it imports statically), collected before Vite writes the
 * preload lists of the dynamic imports: by the time any `import()` runs they are all loaded, so listing them again in every
 * lazy chunk's preload list only adds bytes to the entry (`__vite__mapDeps`). `resolveDependencies` below leaves them out.
 */
const initialChunks = new Set<string>();
const collectInitialChunks: Plugin = {
  name: "octo:initial-chunks",
  generateBundle: {
    order: "pre",
    handler(_options, bundle) {
      initialChunks.clear();
      const visit = (file: string) => {
        const chunk = bundle[file];
        if (initialChunks.has(file) || chunk?.type !== "chunk") return;
        initialChunks.add(file);
        chunk.imports.forEach(visit);
      };
      for (const [file, chunk] of Object.entries(bundle)) if (chunk.type === "chunk" && chunk.isEntry) visit(file);
    },
  },
};

export default defineConfig(() => ({
  // vscodeIconsSubset: curated modern dev icons (<300 KiB raw, <5 KiB/icon; was 1.72 MB).
  // mermaidTrim: strips elk (1.50 MB) and cose-bilkent (81 kB) layout loaders; Mermaid falls back to dagre.
  plugins: [react(), tailwindcss(), collectInitialChunks, vscodeIconsSubset(), mermaidTrim()],
  build: {
    // Irreducible upstream lazy chunks: Monaco's `editor.api` (~2.7 MB) and `@mermaid-js/parser` (`chunk-NGNAAXSQ`,
    // ~629 kB, used by pie/gitGraph). Real initial-JS and total-dist budgets are enforced by `scripts/check-bundle-size.mjs`.
    chunkSizeWarningLimit: 3000,
    rolldownOptions: {
      output: {
        // Everything the page loads at start (the entry and its static imports, `$initial`) in ONE chunk. Left to itself the
        // bundler cut it into ~40 preloaded chunks (each module that a lazy chunk also imports became its own chunk), and
        // gzip compresses one stream far better than forty small files: 160.4 -> 149.7 kB. Lazy chunks import from it.
        codeSplitting: { groups: [{ name: "index", tags: ["$initial" as const] }] },
      },
    },
    modulePreload: {
      // Only for preloads written into JS: the HTML keeps its own modulepreload links.
      resolveDependencies: (_file: string, deps: string[], context: { hostType: "html" | "js" }) =>
        context.hostType === "js" ? deps.filter((dep) => !initialChunks.has(dep)) : deps,
    },
  },
  resolve: {
    alias: {
      "@octo/ui": path.resolve(rootDir, "../../packages/ui/src"),
      "@octo/agent-client": path.resolve(rootDir, "../../packages/agent-client/src"),
    },
  },
  clearScreen: false,
  server: {
    port: uiPort,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));

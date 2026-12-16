import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { mermaidTrim } from "../../scripts/mermaid-trim.mjs";
import { vscodeIconsSubset } from "../../scripts/vscode-icons-subset.mjs";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
// @ts-expect-error node globals are not typed in this project
const host = process.env.TAURI_DEV_HOST as string | undefined;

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
  plugins: [react(), tailwindcss(), collectInitialChunks, vscodeIconsSubset(), mermaidTrim()],
  build: {
    chunkSizeWarningLimit: 3000,
    rolldownOptions: {
      output: {
        codeSplitting: { groups: [{ name: "index", tags: ["$initial" as const] }] },
      },
    },
    modulePreload: {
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
    port: 1440,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host ? { protocol: "ws", host, port: 1441 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));

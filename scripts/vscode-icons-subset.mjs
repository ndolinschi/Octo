// Vite plugin `octo:vscode-icons-subset`: the file tree (packages/ui/src/components/files/vscodeIcons.ts) imports the
// Iconify vscode-icons set (1,731 icons, 3.0 MB; 804 reachable via vscode-icons-js, 1.72 MB). Most of that weight comes
// from ~600 legacy/obscure formats and 63 pathologically large >5 KiB SVGs (e.g. slim 50 KB, composer 88 KB).
// The plugin serves a curated modern developer subset (~150-180 icons, <300 KiB total, <5 KiB/icon); any unlisted icon
// falls back cleanly to `default-file` / `default-folder` / `default-folder-opened` in vscodeIcons.ts.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ICON_SET = "@iconify-json/vscode-icons/icons.json";
const VIRTUAL = "\0octo-vscode-icons-subset";
const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/ui/package.json");
const require = createRequire(ui);

/** Reject individual SVG bodies at or above 5 KiB so a single icon cannot bloat the bundle. */
export const MAX_ICON_BODY_BYTES = 5 * 1024;

/** Sample filenames whose resolved vscode-icons-js glyphs form the curated file icon allowlist. */
export const CURATED_FILES = [
  // Web & JS/TS ecosystem
  "a.ts",
  "a.tsx",
  "a.mts",
  "a.cts",
  "a.d.ts",
  "a.js",
  "a.jsx",
  "a.mjs",
  "a.cjs",
  "a.html",
  "a.htm",
  "a.css",
  "a.scss",
  "a.sass",
  "a.less",
  "a.vue",
  "a.svelte",
  "a.astro",
  "a.graphql",
  "a.gql",
  "a.wasm",
  // Backend, systems & scripting languages
  "a.go",
  "a.rs",
  "a.py",
  "a.pyi",
  "a.ipynb",
  "a.java",
  "a.kt",
  "a.kts",
  "a.swift",
  "a.c",
  "a.h",
  "a.cpp",
  "a.cc",
  "a.hpp",
  "a.cs",
  "a.php",
  "a.rb",
  "a.sh",
  "a.bash",
  "a.zsh",
  "a.fish",
  "a.ps1",
  "a.bat",
  "a.sql",
  "a.proto",
  "a.lua",
  "a.zig",
  "a.ex",
  "a.exs",
  "a.erl",
  "a.hs",
  "a.ml",
  "a.dart",
  "a.r",
  "a.jl",
  "a.scala",
  "a.clj",
  "a.gradle",
  "a.tf",
  "a.tfvars",
  "a.hcl",
  "a.nix",
  // Data, config, docs & assets
  "a.json",
  "a.jsonc",
  "a.json5",
  "a.yaml",
  "a.yml",
  "a.toml",
  "a.xml",
  "a.ini",
  "a.cfg",
  "a.conf",
  "a.properties",
  "a.env",
  "a.md",
  "a.mdx",
  "a.txt",
  "a.csv",
  "a.pdf",
  "a.svg",
  "a.png",
  "a.jpg",
  "a.gif",
  "a.webp",
  "a.ico",
  "a.woff2",
  "a.ttf",
  "a.zip",
  "a.tar",
  "a.lock",
  "a.log",
  "a.diff",
  "a.sqlite",
  "a.db",
  // Well-known project & tooling files
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lockb",
  "tsconfig.json",
  "jsconfig.json",
  "vite.config.ts",
  "vitest.config.ts",
  "jest.config.js",
  "playwright.config.ts",
  "eslint.config.mjs",
  ".eslintrc.json",
  ".prettierrc",
  ".prettierignore",
  "tailwind.config.js",
  "next.config.js",
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".npmrc",
  ".nvmrc",
  ".env",
  ".env.example",
  "Dockerfile",
  "docker-compose.yml",
  ".dockerignore",
  "Makefile",
  "CMakeLists.txt",
  "Cargo.toml",
  "Cargo.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "requirements.txt",
  "Gemfile",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
];

/** Folder names whose closed + opened vscode-icons-js glyphs form the curated folder icon allowlist. */
export const CURATED_FOLDERS = [
  "src",
  "lib",
  "dist",
  "build",
  "out",
  "node_modules",
  "packages",
  "apps",
  "cmd",
  "internal",
  "pkg",
  "api",
  "components",
  "hooks",
  "utils",
  "helpers",
  "styles",
  "css",
  "assets",
  "images",
  "fonts",
  "icons",
  "public",
  "static",
  "docs",
  "scripts",
  "bin",
  "tools",
  "config",
  "test",
  "tests",
  "__tests__",
  "spec",
  "e2e",
  "fixtures",
  "mocks",
  ".git",
  ".github",
  ".vscode",
  "migrations",
  "db",
  "prisma",
  "docker",
  "k8s",
  "terraform",
  "views",
  "pages",
  "routes",
  "store",
  "state",
  "types",
  "models",
  "services",
  "middleware",
  "plugins",
  "themes",
  "locales",
  "client",
  "server",
  "shared",
  "core",
  "cli",
  "examples",
  "proto",
  "templates",
];

/** The curated icon names (`file_type_go.svg`, ...) kept in the production bundle. */
export function reachableIconNames() {
  const lib = require("vscode-icons-js");
  const names = new Set([lib.DEFAULT_FILE, lib.DEFAULT_FOLDER, lib.DEFAULT_ROOT]);
  for (const file of CURATED_FILES) {
    const icon = lib.getIconForFile(file);
    if (icon) names.add(icon);
  }
  const folders = new Set([lib.DEFAULT_FOLDER, lib.DEFAULT_ROOT]);
  for (const folder of CURATED_FOLDERS) {
    const closed = lib.getIconForFolder(folder);
    const open = lib.getIconForOpenFolder(folder);
    if (closed) folders.add(closed);
    if (open) folders.add(open);
  }
  for (const f of folders) {
    names.add(f);
    if (!f.endsWith("_opened.svg")) names.add(f.replace(/\.svg$/, "_opened.svg"));
  }
  return names;
}

/** The Iconify key of an icon name, as vscodeIcons.ts maps it. */
export const iconKey = (svgName) => svgName.replace(/\.svg$/, "").replace(/_/g, "-");

const REQUIRED_DEFAULTS = new Set(["default-file", "default-folder", "default-folder-opened", "default-root-folder", "default-root-folder-opened"]);

/** The Iconify set with only the curated modern dev icons under MAX_ICON_BODY_BYTES. */
export function iconSubset() {
  const full = require(ICON_SET);
  const icons = {};
  for (const name of reachableIconNames()) {
    const key = iconKey(name);
    const entry = full.icons[key];
    if (!entry) continue;
    if (!REQUIRED_DEFAULTS.has(key) && Buffer.byteLength(entry.body, "utf8") >= MAX_ICON_BODY_BYTES) continue;
    icons[key] = entry;
  }
  // vscodeIcons.ts reads `icons` only, never aliases.
  return { ...full, icons, aliases: {} };
}

export function vscodeIconsSubset() {
  let code;
  return {
    name: "octo:vscode-icons-subset",
    enforce: "pre",
    resolveId(id) {
      return id === ICON_SET ? VIRTUAL : null;
    },
    load(id) {
      if (id !== VIRTUAL) return null;
      code ??= `export default ${JSON.stringify(iconSubset())};`;
      return code;
    },
  };
}

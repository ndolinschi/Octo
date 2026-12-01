// Vite plugin `octo:vscode-icons-subset`: the file tree (packages/ui/src/components/files/vscodeIcons.ts) imports the
// whole Iconify vscode-icons set (1,731 icons, 3.0 MB) but can only show the icons `vscode-icons-js` names. The plugin
// serves that import with just those icons: every icon its file-name, extension, language and folder maps return, the
// `_opened` form of every folder icon (getIconForOpenFolder), and the defaults. Unit tests and tsc still read the full
// file; an icon left out would fall back to the default glyph, and scripts/vscode-icons-subset.test.mjs checks that
// every name `vscode-icons-js` can return is kept.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ICON_SET = "@iconify-json/vscode-icons/icons.json";
const VIRTUAL = "\0octo-vscode-icons-subset";
const ui = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/ui/package.json");
const require = createRequire(ui);

/** The icon names (`file_type_go.svg`, ...) `vscode-icons-js` can return. */
export function reachableIconNames() {
  const lib = require("vscode-icons-js");
  const gen = (file, name) => Object.values(require(`vscode-icons-js/dist/generated/${file}`)[name]);
  const files = [
    ...gen("FileNamesToIcon", "FileNamesToIcon"),
    ...gen("FileExtensions1ToIcon", "FileExtensions1ToIcon"),
    ...gen("FileExtensions2ToIcon", "FileExtensions2ToIcon"),
    ...gen("LanguagesToIcon", "LanguagesToIcon"),
    lib.DEFAULT_FILE,
  ];
  const folders = [...gen("FolderNamesToIcon", "FolderNamesToIcon"), lib.DEFAULT_FOLDER, lib.DEFAULT_ROOT];
  const opened = folders.map((f) => f.split(".").shift() + "_opened.svg");
  return new Set([...files, ...folders, ...opened]);
}

/** The Iconify key of an icon name, as vscodeIcons.ts maps it. */
export const iconKey = (svgName) => svgName.replace(/\.svg$/, "").replace(/_/g, "-");

/** The Iconify set with only the icons the file tree can show. */
export function iconSubset() {
  const full = require(ICON_SET);
  const icons = {};
  for (const name of reachableIconNames()) {
    const key = iconKey(name);
    if (full.icons[key]) icons[key] = full.icons[key];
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

import type { Theme } from "./theme";

/**
 * Code colours for all themes: the Monaco themes (`components/files/monaco.ts`) and the chat / preview
 * highlighter (`lib/highlight.ts`) read this one palette. Every token colour is ≥ 4.5:1 on the panel and on the diff tints
 * (a changed word over a changed line, the strongest: dark #294231 / #472f2d, light #c5ded0 / #efd1d0; polish pass F3, item 5,
 * nudged the tokens that fell to 4.1–4.5 there instead of thinning the tints). Comments are a hair off the meta tone
 * (`--octo-fg-3`) for that, never fainter than meta (polish step 4, E4); line numbers sit one step under meta (≈5:1, at the meta
 * tone they were as loud as the code) and the active line's number is `--octo-fg`.
 */
export type CodePalette = {
  text: string;
  strong: string;
  muted: string;
  comment: string;
  keyword: string;
  string: string;
  number: string;
  type: string;
  lineNumber: string;
  lineNumberActive: string;
  overlay: string;
  raised: string;
  err: string;
  warn: string;
  link: string;
  /** Alpha-suffixed neutral (white in dark, black in light). */
  tint: (alpha: string) => string;
};

export const CODE_DARK: CodePalette = {
  text: "#e6e6e6",
  strong: "#f5f5f5",
  muted: "#a4a4a4",
  comment: "#a4a4a4",
  keyword: "#c6a4f8",
  string: "#8fd4a4",
  number: "#f1b467",
  type: "#88c0d0",
  lineNumber: "#7d7d7d",
  lineNumberActive: "#f5f5f5",
  overlay: "#222222",
  raised: "#1a1a1a",
  err: "#fc6b83",
  warn: "#f1b467",
  link: "#eaa83e",
  tint: (a) => `#ffffff${a}`,
};

export const CODE_CURSOR: CodePalette = {
  ...CODE_DARK,
  text: "#eae6e0",
  strong: "#fcfcfc",
  muted: "#a8a39b",
  comment: "#a8a39b",
  keyword: "#eaa83e",
  string: "#8bd4a0",
  number: "#f2b872",
  type: "#88c0d0",
  lineNumber: "#807b74",
  lineNumberActive: "#fcfcfc",
  overlay: "#22211f",
  raised: "#1b1a18",
  err: "#fc6b83",
  warn: "#f1b467",
  link: "#f2bd66",
};

export const CODE_GROK: CodePalette = {
  ...CODE_DARK,
  text: "#ebe8e4",
  strong: "#fcfcfc",
  muted: "#a7a4a0",
  comment: "#a7a4a0",
  keyword: "#ff9554",
  string: "#86d4a0",
  number: "#f1b467",
  type: "#88c0d0",
  lineNumber: "#807d79",
  lineNumberActive: "#fcfcfc",
  overlay: "#22211f",
  raised: "#1a1918",
  err: "#fc6b83",
  warn: "#f1b467",
  link: "#ff9554",
};

export const CODE_GROK_TUI: CodePalette = {
  ...CODE_DARK,
  text: "#e4e4e4",
  strong: "#f0f0f0",
  muted: "#aaaaaa",
  comment: "#aaaaaa",
  keyword: "#bb9af7",
  string: "#9ece6a",
  number: "#ff9e64",
  type: "#88c0d0",
  lineNumber: "#7c7c7c",
  lineNumberActive: "#f0f0f0",
  overlay: "#222222",
  raised: "#191919",
  err: "#f7768e",
  warn: "#e0af68",
  link: "#b4dc88",
};

export const CODE_CLAUDE: CodePalette = {
  ...CODE_DARK,
  text: "#e2ddd4",
  strong: "#f2efe9",
  muted: "#aba397",
  comment: "#aba397",
  keyword: "#e2987b",
  string: "#a7c68b",
  number: "#e0a960",
  type: "#7fc6b2",
  lineNumber: "#847c71",
  lineNumberActive: "#f2efe9",
  overlay: "#25221e",
  raised: "#1e1b18",
  err: "#eb7a72",
  warn: "#e0a960",
  link: "#ea9678",
};

export const CODE_CODEX: CodePalette = {
  ...CODE_DARK,
  text: "#dde3e0",
  strong: "#f0f2f1",
  muted: "#a0aaa5",
  comment: "#a0aaa5",
  keyword: "#79c8a8",
  string: "#9ac78f",
  number: "#dfb064",
  type: "#76bfd9",
  lineNumber: "#7c8681",
  lineNumberActive: "#f0f2f1",
  overlay: "#212524",
  raised: "#1a1d1c",
  err: "#f07b78",
  warn: "#dfb064",
  link: "#52c99d",
};

export const CODE_OPENCODE: CodePalette = {
  ...CODE_DARK,
  text: "#e0dff0",
  strong: "#f0f0f5",
  muted: "#a4a4b5",
  comment: "#a4a4b5",
  keyword: "#b29eff",
  string: "#99c897",
  number: "#e3b368",
  type: "#76c9c2",
  lineNumber: "#7e7e8f",
  lineNumberActive: "#f0f0f5",
  overlay: "#222228",
  raised: "#1a1a1f",
  err: "#f27c85",
  warn: "#e3b368",
  link: "#b8a4f8",
};

export const CODE_LIGHT: CodePalette = {
  text: "#262626",
  strong: "#141414",
  muted: "#5e5e5e",
  comment: "#5d5d5d",
  keyword: "#2a5da1",
  string: "#3b672a",
  number: "#845111",
  type: "#146863",
  lineNumber: "#707070",
  lineNumberActive: "#1a1a1a",
  overlay: "#ffffff",
  raised: "#f5f5f5",
  err: "#b42a23",
  warn: "#8a5512",
  link: "#0958c2",
  tint: (a) => `#000000${a}`,
};

export const CODE_PALETTES: Record<Theme, CodePalette> = {
  dark: CODE_DARK,
  cursor: CODE_CURSOR,
  grok: CODE_GROK,
  "grok-tui": CODE_GROK_TUI,
  claude: CODE_CLAUDE,
  codex: CODE_CODEX,
  opencode: CODE_OPENCODE,
  light: CODE_LIGHT,
};

import type { ITheme } from "@xterm/xterm";

function cssVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = style.getPropertyValue(name).trim();
  return val || fallback;
}

export function readXtermTheme(): ITheme {
  if (typeof document === "undefined") {
    return { background: "#121212", foreground: "#f5f5f5" };
  }
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const light = root.getAttribute("data-theme") === "light";

  const background = cssVar(style, "--octo-panel", light ? "#ffffff" : "#121212");
  const foreground = cssVar(style, "--octo-fg", light ? "#171717" : "#f5f5f5");
  const selectionBackground = cssVar(style, "--octo-selection", light ? "rgba(37, 99, 235, 0.2)" : "rgba(255, 255, 255, 0.18)");

  if (light) {
    return {
      background,
      foreground,
      cursor: foreground,
      cursorAccent: background,
      selectionBackground,
      black: "#1f2328",
      red: "#cf222e",
      green: "#116329",
      yellow: "#7d4e00",
      blue: "#0969da",
      magenta: "#8250df",
      cyan: "#1b7c83",
      white: "#6e7781",
      brightBlack: "#57606a",
      brightRed: "#a40e26",
      brightGreen: "#1a7f37",
      brightYellow: "#9a6700",
      brightBlue: "#218bff",
      brightMagenta: "#a475f9",
      brightCyan: "#3192aa",
      brightWhite: "#24292f",
    };
  }

  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    selectionBackground,
    black: "#181818",
    red: cssVar(style, "--octo-err", "#fc6b83"),
    green: cssVar(style, "--octo-ok", "#70b489"),
    yellow: cssVar(style, "--octo-warn", "#f1b467"),
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#88c0d0",
    white: cssVar(style, "--octo-fg-2", "#b8b8b8"),
    brightBlack: "#787878",
    brightRed: "#ff90a3",
    brightGreen: "#9ece6a",
    brightYellow: "#f5c985",
    brightBlue: "#93adff",
    brightMagenta: "#d2b8ff",
    brightCyan: "#9dd4e2",
    brightWhite: "#ffffff",
  };
}

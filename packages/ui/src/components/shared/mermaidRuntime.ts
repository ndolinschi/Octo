import type { MermaidConfig } from "mermaid";
import { useSyncExternalStore } from "react";
import { errorMessage } from "../../lib/format";

type MermaidModule = typeof import("mermaid").default;

const MAX_CACHE_ENTRIES = 100;
const MAX_TEXT_SIZE = 50_000;
const SECURE_KEYS: string[] = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "theme", "themeVariables", "themeCSS"];

export type MermaidCache = {
  get(key: string): string | undefined;
  set(key: string, svg: string): void;
  has(key: string): boolean;
  clear(): void;
  readonly size: number;
};

/** Collision-free cache key pairing a theme snapshot and diagram source. */
export function mermaidCacheKey(themeKey: string, code: string): string {
  return `${themeKey.length}:${themeKey}:${code}`;
}

/** Bounded LRU cache keyed by theme + source so remounted turns render without flicker. */
export function createMermaidCache(maxEntries = MAX_CACHE_ENTRIES): MermaidCache {
  const entries = new Map<string, string>();
  const limit = Math.max(1, Math.floor(maxEntries));
  return {
    get(key: string): string | undefined {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key: string, svg: string): void {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, svg);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    has(key: string): boolean {
      return entries.has(key);
    },
    clear(): void {
      entries.clear();
    },
    get size(): number {
      return entries.size;
    },
  };
}

const svgCache = createMermaidCache(MAX_CACHE_ENTRIES);

export function getCachedMermaidSvg(code: string, themeKey: string): string | undefined {
  return svgCache.get(mermaidCacheKey(themeKey, code));
}

type RgbColor = { r: number; g: number; b: number; a: number };

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHexByte(n: number): string {
  return clampByte(n).toString(16).padStart(2, "0");
}

function parseChannel(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? (pct * 255) / 100 : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseAlpha(token: string): number | null {
  const trimmed = token.trim();
  if (trimmed.endsWith("%")) {
    const pct = Number(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : null;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : null;
}

function parseCssColor(value: string): RgbColor | null {
  const raw = value.trim().toLowerCase();
  if (!raw) return null;

  if (raw.startsWith("#")) {
    const hex = raw.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      const r = hex.charAt(0);
      const g = hex.charAt(1);
      const b = hex.charAt(2);
      return {
        r: Number.parseInt(r + r, 16),
        g: Number.parseInt(g + g, 16),
        b: Number.parseInt(b + b, 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{4}$/.test(hex)) {
      const r = hex.charAt(0);
      const g = hex.charAt(1);
      const b = hex.charAt(2);
      const a = hex.charAt(3);
      return {
        r: Number.parseInt(r + r, 16),
        g: Number.parseInt(g + g, 16),
        b: Number.parseInt(b + b, 16),
        a: Number.parseInt(a + a, 16) / 255,
      };
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{8}$/.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: Number.parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+?)\s*\)$/.exec(raw);
  if (!rgbMatch) return null;
  const body = rgbMatch[1];
  if (!body) return null;

  let channelParts: string[];
  let alphaToken: string | undefined;

  if (body.includes(",")) {
    const parts = body.split(",").map((p) => p.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    channelParts = parts.slice(0, 3);
    alphaToken = parts[3];
  } else {
    const slashParts = body.split("/").map((p) => p.trim());
    if (slashParts.length > 2) return null;
    const rgbPart = slashParts[0];
    if (!rgbPart) return null;
    channelParts = rgbPart.split(/\s+/);
    if (channelParts.length !== 3) return null;
    alphaToken = slashParts[1];
  }

  const r = parseChannel(channelParts[0] ?? "");
  const g = parseChannel(channelParts[1] ?? "");
  const b = parseChannel(channelParts[2] ?? "");
  if (r === null || g === null || b === null) return null;

  const a = alphaToken !== undefined ? parseAlpha(alphaToken) : 1;
  if (a === null) return null;
  return { r, g, b, a };
}

/**
 * Normalizes a CSS color (`#rgb`, `#rrggbb`, `rgb(r, g, b)`, CSS Color 4 `rgb(r g b / a)`) to `#rrggbb`
 * so Mermaid's `khroma` parser never chokes on CSS variables or modern rgb syntax.
 * When `backdropHex` is given and alpha < 1, composites over the backdrop for accurate translucent hairlines.
 */
export function cssColorToHex(value: string, fallback = "#888888", backdropHex?: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "transparent") {
    return backdropHex ? cssColorToHex(backdropHex, fallback) : fallback;
  }
  const parsed = parseCssColor(trimmed);
  if (!parsed) return fallback;

  let { r, g, b } = parsed;
  if (parsed.a < 1 && backdropHex) {
    const bg = parseCssColor(backdropHex);
    if (bg) {
      r = r * parsed.a + bg.r * (1 - parsed.a);
      g = g * parsed.a + bg.g * (1 - parsed.a);
      b = b * parsed.a + bg.b * (1 - parsed.a);
    }
  }
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

function normalizeUrlForCheck(value: string): string {
  const decoded = decodeHtmlEntities(value);
  let out = "";
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) out += decoded[i] ?? "";
  }
  return out;
}

function sanitizeCssBlock(css: string): string {
  return css
    .replace(/@import\b[^;]*(?:;|$)/gi, "")
    .replace(/expression\s*\([^)]*\)/gi, "none")
    .replace(/(?:-moz-binding|behavior)\s*:[^;]*(?:;|$)/gi, "")
    .replace(/url\s*\(\s*([^)]*)\s*\)/gi, (match, rawTarget: string) => {
      const unwrapped = rawTarget.trim().replace(/^["']|["']$/g, "");
      const normalized = normalizeUrlForCheck(unwrapped);
      return normalized.startsWith("#") ? match : "none";
    });
}

const URL_PRESENTATION_ATTRS = new Set(["fill", "stroke", "filter", "mask", "clip-path", "marker-start", "marker-mid", "marker-end", "cursor"]);
const RESOURCE_URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction", "poster", "data"]);

function isExternalResourceUrl(normalized: string): boolean {
  return /^(?:https?:|ftp:|file:|\/\/)/i.test(normalized);
}

function isDangerousUri(normalized: string): boolean {
  return /^(?:javascript|vbscript):/i.test(normalized) || /^data:text\/html/i.test(normalized);
}

/**
 * Pure defense-in-depth SVG sanitizer for Mermaid output.
 * Strips scripts, inline event handlers, javascript: URIs, external resource loads (`<image href="http...">`,
 * `<use href="http...">`), and external CSS `url(...)` / `@import` while preserving internal `#fragment` refs.
 */
export function sanitizeMermaidSvg(svg: string): string {
  // 1. Strip dangerous embedded elements outright.
  let out = svg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/\s*>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, "")
    .replace(/<iframe\b[^>]*\/\s*>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, "")
    .replace(/<embed\b[^>]*\/?\s*>/gi, "")
    .replace(/<link\b[^>]*\/?\s*>/gi, "")
    .replace(/<base\b[^>]*\/?\s*>/gi, "");

  // 2. Sanitize <style> blocks to eliminate @import and external url(http...)/url(//...).
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open: string, css: string, close: string) => {
    return `${open}${sanitizeCssBlock(css)}${close}`;
  });

  // 3. Sanitize attributes on every remaining opening tag without touching text content.
  out = out.replace(/<([a-zA-Z][\w:-]*)((?:\s+(?:[^<>"']+|"[^"]*"|'[^']*')*)?)(\s*\/?)>/g, (_tag, tagName: string, attrs: string, selfClose: string) => {
    if (!attrs) return `<${tagName}${selfClose}>`;
    const lowerTag = tagName.toLowerCase();
    const cleanedAttrs = attrs.replace(
      /\s+([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
      (attrMatch, attrName: string, dqVal: string | undefined, sqVal: string | undefined, unqVal: string | undefined) => {
        const lowerAttr = attrName.toLowerCase();
        if (/^on[a-z]+$/.test(lowerAttr)) return "";

        const rawVal = dqVal ?? sqVal ?? unqVal;
        if (rawVal === undefined) return attrMatch;
        const quote = sqVal !== undefined ? "'" : '"';

        if (RESOURCE_URL_ATTRS.has(lowerAttr)) {
          const normalized = normalizeUrlForCheck(rawVal);
          if (isDangerousUri(normalized)) return "";
          if (isExternalResourceUrl(normalized) && (lowerTag !== "a" || lowerAttr !== "href")) {
            return "";
          }
          if (lowerTag === "image" || lowerTag === "use" || lowerTag === "feimage") {
            if (!normalized.startsWith("#")) return "";
          }
          return attrMatch;
        }

        if (lowerAttr === "style") {
          return ` ${attrName}=${quote}${sanitizeCssBlock(rawVal)}${quote}`;
        }

        if (URL_PRESENTATION_ATTRS.has(lowerAttr) && /url\s*\(/i.test(rawVal)) {
          return ` ${attrName}=${quote}${sanitizeCssBlock(rawVal)}${quote}`;
        }

        return attrMatch;
      },
    );
    return `<${tagName}${cleanedAttrs}${selfClose}>`;
  });

  return out;
}

/** Scopes internal SVG element IDs so multiple mounts (e.g. inline + zoom modal) never collide. */
export function scopeSvgIds(svg: string, suffix: string): string {
  const ids = new Set<string>();
  svg.replace(/\bid="([^"]+)"/g, (_, id: string) => {
    ids.add(id);
    return "";
  });
  if (ids.size === 0) return svg;

  let out = svg.replace(/\bid="([^"]+)"/g, (_, id: string) => `id="${id}-${suffix}"`);
  out = out.replace(/url\((["']?)#([^)"']+)\1\)/g, (match, q: string, id: string) => (ids.has(id) ? `url(${q}#${id}-${suffix}${q})` : match));
  out = out.replace(/(xlink:)?href=(["'])#([^"']+)\2/g, (match, xlink: string | undefined, q: string, id: string) =>
    ids.has(id) ? `${xlink ?? ""}href=${q}#${id}-${suffix}${q}` : match,
  );
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open: string, css: string, close: string) => {
    const rewritten = css.replace(/#([A-Za-z_][\w-]*)/g, (sel, id: string) => (ids.has(id) ? `#${id}-${suffix}` : sel));
    return `${open}${rewritten}${close}`;
  });
  return out;
}

/** Concise, single-line-friendly parse error text for inline display. */
export function formatMermaidError(err: unknown): string {
  const raw = errorMessage(err).trim();
  if (!raw) return "Invalid Mermaid diagram syntax.";
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const concise = lines.slice(0, 2).join(" ");
  return concise.length > 220 ? `${concise.slice(0, 219).trimEnd()}…` : concise;
}

function readDocumentThemeKey(): string {
  if (typeof document === "undefined") return "dark";
  const root = document.documentElement;
  const theme = root.getAttribute("data-theme") ?? "dark";
  const cls = root.className;
  const style = root.getAttribute("style") ?? "";
  return `${theme}|${cls}|${style}`;
}

function subscribeDocumentTheme(onStoreChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => undefined;
  }
  const observer = new MutationObserver(onStoreChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "class", "style"],
  });
  return () => observer.disconnect();
}

/** Tracks live theme changes on `document.documentElement` across all 6 Octo palettes. */
export function useDocumentThemeKey(): string {
  return useSyncExternalStore(subscribeDocumentTheme, readDocumentThemeKey, () => "dark");
}

function buildThemeVariables(): Record<string, string | boolean> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { darkMode: true, background: "#1d1d1d", primaryColor: "#232323", primaryTextColor: "#f0f0f0", lineColor: "#a2a2a2" };
  }
  const root = document.documentElement;
  const isLight = root.getAttribute("data-theme") === "light";
  const cs = window.getComputedStyle(root);
  const read = (token: string, fallback: string, backdrop?: string) => cssColorToHex(cs.getPropertyValue(token), fallback, backdrop);

  const codeBg = read("--octo-code-bg", isLight ? "#efefef" : "#1d1d1d");
  const panel = read("--octo-panel", isLight ? "#ffffff" : "#171717");
  const raised = read("--octo-raised", isLight ? "#f3f3f3" : "#232323");
  const fg = read("--octo-fg", isLight ? "#1a1a1a" : "#f0f0f0");
  const fg2 = read("--octo-fg-2", isLight ? "#424242" : "#c6c6c6");
  const fg3 = read("--octo-fg-3", isLight ? "#5e5e5e" : "#a2a2a2");
  const lineStrong = read("--octo-line-strong", isLight ? "#d0d0d0" : "#3f3f3f", codeBg);
  const accent = read("--octo-accent", isLight ? "#0a66e0" : "#5c9dff");
  const ok = read("--octo-ok", isLight ? "#17703d" : "#5fbf7f");
  const err = read("--octo-err", isLight ? "#b42a23" : "#f6847e");
  const warn = read("--octo-warn", isLight ? "#8a5512" : "#d8b07a");

  return {
    darkMode: !isLight,
    fontFamily: '"Inter Variable", ui-sans-serif, system-ui, -apple-system, sans-serif',
    fontSize: "13px",
    background: codeBg,
    mainBkg: raised,
    primaryColor: raised,
    primaryTextColor: fg,
    primaryBorderColor: lineStrong,
    secondaryColor: panel,
    secondaryTextColor: fg2,
    secondaryBorderColor: lineStrong,
    tertiaryColor: codeBg,
    tertiaryTextColor: fg2,
    tertiaryBorderColor: lineStrong,
    lineColor: fg3,
    textColor: fg,
    nodeBorder: lineStrong,
    nodeTextColor: fg,
    clusterBkg: panel,
    clusterBorder: lineStrong,
    defaultLinkColor: fg3,
    titleColor: fg,
    edgeLabelBackground: codeBg,
    actorBkg: raised,
    actorBorder: lineStrong,
    actorTextColor: fg,
    actorLineColor: fg3,
    signalColor: fg2,
    signalTextColor: fg,
    labelBoxBkgColor: panel,
    labelBoxBorderColor: lineStrong,
    labelTextColor: fg,
    loopTextColor: fg2,
    noteBkgColor: panel,
    noteBorderColor: accent,
    noteTextColor: fg,
    activationBkgColor: raised,
    activationBorderColor: accent,
    sequenceNumberColor: codeBg,
    sectionBkgColor: panel,
    altSectionBkgColor: raised,
    sectionBkgColor2: panel,
    taskBkgColor: raised,
    taskBorderColor: accent,
    taskTextColor: fg,
    taskTextOutsideColor: fg2,
    activeTaskBkgColor: accent,
    activeTaskBorderColor: accent,
    doneTaskBkgColor: ok,
    doneTaskBorderColor: ok,
    critBkgColor: err,
    critBorderColor: err,
    todayLineColor: warn,
    cScale0: accent,
    cScale1: ok,
    cScale2: warn,
    cScale3: err,
    git0: accent,
    git1: ok,
    git2: warn,
    git3: err,
    pie1: accent,
    pie2: ok,
    pie3: warn,
    pie4: err,
    pieStrokeColor: codeBg,
    pieSectionTextColor: fg,
    pieLegendTextColor: fg2,
    pieTitleTextColor: fg,
  };
}

let mermaidLoader: Promise<MermaidModule> | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let renderSeq = 0;

function loadMermaid(): Promise<MermaidModule> {
  mermaidLoader ??= import("mermaid").then(
    (m) => m.default,
    (e: unknown) => {
      mermaidLoader = null;
      throw e;
    },
  );
  return mermaidLoader;
}

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(task, task);
  renderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Renders a Mermaid diagram using a serialized queue, hardened Mermaid config, live Octo theme tokens,
 * defense-in-depth SVG sanitization, and an LRU cache.
 */
export function renderMermaid(code: string, themeKey: string): Promise<string> {
  const key = mermaidCacheKey(themeKey, code);
  const cached = svgCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  return enqueueRender(async () => {
    const insideCached = svgCache.get(key);
    if (insideCached !== undefined) return insideCached;

    const mermaid = await loadMermaid();
    const config: MermaidConfig = {
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      maxTextSize: MAX_TEXT_SIZE,
      secure: SECURE_KEYS,
      theme: "base",
      themeVariables: buildThemeVariables(),
    };
    mermaid.initialize(config);

    const id = `octo-mermaid-${++renderSeq}`;
    try {
      const { svg } = await mermaid.render(id, code);
      const safeSvg = sanitizeMermaidSvg(svg);
      svgCache.set(key, safeSvg);
      return safeSvg;
    } finally {
      // Mermaid creates a temporary container `#d<id>` on document.body during render; ensure cleanup on error.
      if (typeof document !== "undefined") {
        document.getElementById(`d${id}`)?.remove();
      }
    }
  });
}

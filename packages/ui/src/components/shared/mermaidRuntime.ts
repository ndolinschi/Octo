import type { MermaidConfig } from "mermaid";
import { useSyncExternalStore } from "react";
import { errorMessage } from "../../lib/format";

type MermaidModule = typeof import("mermaid").default;

const MAX_CACHE_ENTRIES = 100;
const MAX_TEXT_SIZE = 50_000;
const DEFAULT_WIDTH = 800;
const DEFAULT_HEIGHT = 450;
const SECURE_KEYS: string[] = ["secure", "securityLevel", "startOnLoad", "maxTextSize", "theme", "themeVariables", "themeCSS"];

export type MermaidRenderResult = {
  svg: string;
  width: number;
  height: number;
  blobUrl: string | null;
};

export type MermaidCache<V = MermaidRenderResult> = {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  has(key: string): boolean;
  clear(): void;
  readonly size: number;
};

/** Collision-free cache key pairing a theme snapshot and diagram source. */
export function mermaidCacheKey(themeKey: string, code: string): string {
  return `${themeKey.length}:${themeKey}:${code}`;
}

/** Bounded LRU cache keyed by theme + source so remounted turns render without flicker. */
export function createMermaidCache<V = string>(maxEntries = MAX_CACHE_ENTRIES, onEvict?: (value: V) => void): MermaidCache<V> {
  const entries = new Map<string, V>();
  const limit = Math.max(1, Math.floor(maxEntries));
  return {
    get(key: string): V | undefined {
      const hit = entries.get(key);
      if (hit === undefined) return undefined;
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key: string, value: V): void {
      const prev = entries.get(key);
      if (prev !== undefined) {
        entries.delete(key);
        if (prev !== value) onEvict?.(prev);
      }
      entries.set(key, value);
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        const evicted = entries.get(oldest);
        entries.delete(oldest);
        if (evicted !== undefined) onEvict?.(evicted);
      }
    },
    has(key: string): boolean {
      return entries.has(key);
    },
    clear(): void {
      if (onEvict) {
        for (const value of entries.values()) onEvict(value);
      }
      entries.clear();
    },
    get size(): number {
      return entries.size;
    },
  };
}

function revokeResult(result: MermaidRenderResult): void {
  if (result.blobUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(result.blobUrl);
  }
}

const renderCache = createMermaidCache<MermaidRenderResult>(MAX_CACHE_ENTRIES, revokeResult);

export function getCachedMermaidResult(code: string, themeKey: string): MermaidRenderResult | undefined {
  return renderCache.get(mermaidCacheKey(themeKey, code));
}

export function getCachedMermaidSvg(code: string, themeKey: string): string | undefined {
  return renderCache.get(mermaidCacheKey(themeKey, code))?.svg;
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
  return /^(?:javascript|vbscript):/i.test(normalized) || /^data:(?:text\/html|image\/svg\+xml)/i.test(normalized);
}

const DANGEROUS_PAIRED_TAGS = /<(script|iframe|object|foreignobject|animate|set)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

/**
 * Pure defense-in-depth SVG sanitizer for Mermaid output.
 * Strips scripts, foreignObject, SMIL animate/set, inline event handlers, javascript:/data:image/svg+xml URIs,
 * external resource loads (`<image href="http...">`, `<use href="http...">`), and external CSS `url(...)` / `@import`
 * while preserving internal `#fragment` refs.
 */
export function sanitizeMermaidSvg(svg: string): string {
  let out = svg;
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out.replace(DANGEROUS_PAIRED_TAGS, "");
  }
  out = out.replace(/<\/?(?:script|iframe|object|embed|link|base|foreignobject|animate|set)\b[^>]*\/?\s*>/gi, "");

  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi, (_m, open: string, css: string, close: string) => {
    return `${open}${sanitizeCssBlock(css)}${close}`;
  });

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

/** Extracts intrinsic pixel dimensions from the root `<svg>`'s `viewBox` (falling back to numeric `width`/`height`). */
export function extractSvgDimensions(svg: string): { width: number; height: number } {
  const openTag = /<svg\b([^>]*)>/i.exec(svg)?.[1];
  if (!openTag) return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };

  const vb = /\bviewBox\s*=\s*["']\s*([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i.exec(openTag);
  if (vb) {
    const w = Number(vb[3]);
    const h = Number(vb[4]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  }

  const wAttr = /\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i.exec(openTag)?.[1];
  const hAttr = /\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i.exec(openTag)?.[1];
  const w = wAttr ? Number(wAttr) : NaN;
  const h = hAttr ? Number(hAttr) : NaN;
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: Math.ceil(w), height: Math.ceil(h) };
  }
  return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
}

/**
 * Normalizes the root `<svg>` tag for standalone `image/svg+xml` Blob rendering and crisp vector scaling:
 * guarantees `xmlns`, removes Mermaid's restrictive `max-width` inline style, and stamps explicit numeric `width`/`height`.
 */
export function prepareStandaloneSvg(svg: string, width: number, height: number): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let cleaned = attrs
      .replace(/\s+width\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\s+height\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\s+preserveAspectRatio\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
      .replace(/\s+style\s*=\s*("([^"]*)"|'([^']*)')/gi, (_m, _q: string, dq: string | undefined, sq: string | undefined) => {
        const val = (dq ?? sq ?? "").replace(/\bmax-width\s*:[^;]*(?:;|$)/gi, "").trim();
        return val ? ` style="${val}"` : "";
      });
    if (!/\bxmlns\s*=/i.test(cleaned)) {
      cleaned = ` xmlns="http://www.w3.org/2000/svg"${cleaned}`;
    }
    return `<svg${cleaned} width="${width}" height="${height}" preserveAspectRatio="xMidYMid meet">`;
  });
}

/** Scopes internal SVG element IDs so multiple mounts (when rendered inline) never collide. */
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

// Single shared MutationObserver watching ONLY `data-theme` so viewport/scroll/drag style mutations never re-render diagrams.
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;
let cachedThemeKey = "dark";

function readDocumentThemeKey(): string {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.getAttribute("data-theme") ?? "dark";
}

function subscribeDocumentTheme(onStoreChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => undefined;
  }
  if (themeListeners.size === 0) {
    cachedThemeKey = readDocumentThemeKey();
    themeObserver = new MutationObserver(() => {
      const next = readDocumentThemeKey();
      if (next === cachedThemeKey) return;
      cachedThemeKey = next;
      for (const listener of themeListeners) listener();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }
  themeListeners.add(onStoreChange);
  return () => {
    themeListeners.delete(onStoreChange);
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  };
}

/** Tracks live theme changes on `document.documentElement` across all 6 Octo palettes. */
export function useDocumentThemeKey(): string {
  return useSyncExternalStore(subscribeDocumentTheme, readDocumentThemeKey, () => "dark");
}

function buildThemeVariables(): Record<string, string | boolean> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { darkMode: true, background: "#0e0e0e", primaryColor: "#1a1a1a", primaryTextColor: "#f5f5f5", lineColor: "#989898" };
  }
  const root = document.documentElement;
  const isLight = root.getAttribute("data-theme") === "light";
  const cs = window.getComputedStyle(root);
  const read = (token: string, fallback: string, backdrop?: string) => cssColorToHex(cs.getPropertyValue(token), fallback, backdrop);

  const codeBg = read("--octo-code-bg", isLight ? "#efefef" : "#0e0e0e");
  const panel = read("--octo-panel", isLight ? "#ffffff" : "#121212");
  const raised = read("--octo-raised", isLight ? "#f3f3f3" : "#1a1a1a");
  const fg = read("--octo-fg", isLight ? "#1a1a1a" : "#f5f5f5");
  const fg2 = read("--octo-fg-2", isLight ? "#424242" : "#b8b8b8");
  const fg3 = read("--octo-fg-3", isLight ? "#5e5e5e" : "#989898");
  const lineStrong = read("--octo-line-strong", isLight ? "#d0d0d0" : "#333333", codeBg);
  const accent = read("--octo-accent", isLight ? "#0a66e0" : "#d4d4d4");
  const ok = read("--octo-ok", isLight ? "#17703d" : "#70b489");
  const err = read("--octo-err", isLight ? "#b42a23" : "#fc6b83");
  const warn = read("--octo-warn", isLight ? "#8a5512" : "#f1b467");

  return {
    darkMode: !isLight,
    // System UI font stack ensures identical metrics inside standalone image/svg+xml Blob rendering (no missing webfont flash).
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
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
let lastInitThemeKey: string | null = null;
let sandboxEl: HTMLDivElement | null = null;

function getRenderSandbox(): HTMLDivElement | undefined {
  if (typeof document === "undefined") return undefined;
  if (sandboxEl?.isConnected) return sandboxEl;
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true");
  el.style.cssText = "position:fixed;left:-99999px;top:0;width:1px;height:1px;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict;";
  document.body.appendChild(el);
  sandboxEl = el;
  return el;
}

function yieldFrame(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => resolve());
    } else {
      window.setTimeout(resolve, 0);
    }
  });
}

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
  const run = renderQueue.then(async () => {
    // Yield a frame between queued renders so back-to-back diagrams never stall typing or scrolling.
    await yieldFrame();
    return task();
  });
  renderQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function createSvgBlobUrl(svg: string): string | null {
  if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return null;
  }
  return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
}

/**
 * Renders a Mermaid diagram using an isolated offscreen sandbox, cached per-theme initialization,
 * defense-in-depth SVG sanitization, standalone Blob URL rasterization (zero DOM bloat, zero CSS flicker),
 * and a bounded LRU cache.
 */
export function renderMermaid(code: string, themeKey: string): Promise<MermaidRenderResult> {
  const key = mermaidCacheKey(themeKey, code);
  const cached = renderCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  return enqueueRender(async () => {
    const insideCached = renderCache.get(key);
    if (insideCached !== undefined) return insideCached;

    const mermaid = await loadMermaid();
    const activeThemeKey = readDocumentThemeKey();
    if (lastInitThemeKey !== activeThemeKey) {
      const config: MermaidConfig = {
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        maxTextSize: MAX_TEXT_SIZE,
        secure: SECURE_KEYS,
        theme: "base",
        htmlLabels: false,
        flowchart: { useMaxWidth: false },
        class: { htmlLabels: false },
        er: { useMaxWidth: false },
        sequence: { useMaxWidth: false },
        gantt: { useMaxWidth: false },
        pie: { useMaxWidth: false },
        themeVariables: buildThemeVariables(),
      };
      mermaid.initialize(config);
      lastInitThemeKey = activeThemeKey;
    }

    const id = `octo-mermaid-${++renderSeq}`;
    const sandbox = getRenderSandbox();
    try {
      const { svg } = await mermaid.render(id, code, sandbox);
      const safeSvg = sanitizeMermaidSvg(svg);
      const { width, height } = extractSvgDimensions(safeSvg);
      const standaloneSvg = prepareStandaloneSvg(safeSvg, width, height);
      const postThemeKey = readDocumentThemeKey();
      const themeStable = postThemeKey === activeThemeKey;
      // Only cache under the requested themeKey when the live document theme matched throughout;
      // otherwise cache under activeThemeKey if stable (so the follow-up render hits cache without leaking a Blob URL).
      const cacheTargetKey = themeStable ? (activeThemeKey === themeKey ? key : mermaidCacheKey(activeThemeKey, code)) : null;
      const result: MermaidRenderResult = {
        svg: standaloneSvg,
        width,
        height,
        blobUrl: cacheTargetKey !== null ? createSvgBlobUrl(standaloneSvg) : null,
      };
      if (cacheTargetKey !== null) renderCache.set(cacheTargetKey, result);
      return result;
    } finally {
      if (sandbox) sandbox.replaceChildren();
      if (typeof document !== "undefined") {
        document.getElementById(`d${id}`)?.remove();
      }
    }
  });
}

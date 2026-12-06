import type { BotAvatarColor, BotAvatarIcon } from "@octo/agent-client";

export type BotAvatarShape = "pebble" | "droplet" | "squircle" | "capsule" | "circle" | "hex" | "cloud" | "triangle";

export type BotAvatarExpression = "calm" | "happy" | "curious" | "wink";

export type BotAvatarShapeDef = {
  id: BotAvatarShape;
  label: string;
  body: string;
  /** Optional SVG transform on the silhouette (for playfully tilted organic marks). */
  transform?: string;
  /** Optical center and rotation of the twin cut-out eyes on the 24×24 viewBox. */
  eyes: { cx: number; cy: number; tilt: number };
};

export const BOT_AVATAR_SHAPES: readonly BotAvatarShapeDef[] = [
  {
    id: "pebble",
    label: "Pebble",
    body: "M13.6 2.8C18.4 2.8 21.8 6.4 21.6 11.4C21.4 16.8 17.2 21.1 11.4 21.2C6.1 21.3 2.4 17.8 2.4 13.0C2.4 7.7 7.6 2.8 13.6 2.8Z",
    eyes: { cx: 12.2, cy: 11.6, tilt: -6 },
  },
  {
    id: "droplet",
    label: "Droplet",
    body: "M12 2.3C14.1 2.3 20.4 9.1 20.4 14.3C20.4 18.8 16.7 21.7 12 21.7C7.3 21.7 3.6 18.8 3.6 14.3C3.6 9.1 9.9 2.3 12 2.3Z",
    transform: "rotate(-10 12 12)",
    eyes: { cx: 12.1, cy: 13.9, tilt: -8 },
  },
  {
    id: "squircle",
    label: "Squircle",
    body: "M12 3.2C17.9 3.2 20.8 6.1 20.8 12C20.8 17.9 17.9 20.8 12 20.8C6.1 20.8 3.2 17.9 3.2 12C3.2 6.1 6.1 3.2 12 3.2Z",
    transform: "rotate(-14 12 12)",
    eyes: { cx: 12.1, cy: 11.8, tilt: -11 },
  },
  {
    id: "capsule",
    label: "Capsule",
    body: "M9 5.2H15A6.8 6.8 0 0 1 21.8 12A6.8 6.8 0 0 1 15 18.8H9A6.8 6.8 0 0 1 2.2 12A6.8 6.8 0 0 1 9 5.2Z",
    eyes: { cx: 12, cy: 12, tilt: 0 },
  },
  {
    id: "circle",
    label: "Circle",
    body: "M12 2.4A9.6 9.6 0 1 0 12 21.6A9.6 9.6 0 1 0 12 2.4Z",
    eyes: { cx: 12.2, cy: 11.4, tilt: -4 },
  },
  {
    id: "hex",
    label: "Hexagon",
    body: "M9.9 3Q12 1.8 14.1 3L18.7 5.7Q20.8 6.9 20.8 9.3V14.7Q20.8 17.1 18.7 18.3L14.1 21Q12 22.2 9.9 21L5.3 18.3Q3.2 17.1 3.2 14.7V9.3Q3.2 6.9 5.3 5.7Z",
    eyes: { cx: 12, cy: 11.8, tilt: 0 },
  },
  {
    id: "cloud",
    label: "Cloud",
    body: "M8 18.8C5.1 18.8 2.8 16.6 2.8 13.8C2.8 11.5 4.4 9.5 6.6 9C6.8 6.1 9.1 4 12 4C14.9 4 17.2 6.1 17.4 9C19.6 9.5 21.2 11.5 21.2 13.8C21.2 16.6 18.9 18.8 16 18.8C14.7 19.6 13.4 20 12 20C10.6 20 9.3 19.6 8 18.8Z",
    eyes: { cx: 12, cy: 12.3, tilt: 0 },
  },
  {
    id: "triangle",
    label: "Triangle",
    body: "M9.4 4.4C10.6 2.3 13.4 2.3 14.6 4.4C17.2 8.9 19.3 12.7 20.8 15.6C22 17.9 20.4 20.5 17.8 20.5C14 20.7 10 20.7 6.2 20.5C3.6 20.5 2 17.9 3.2 15.6C4.7 12.7 6.8 8.9 9.4 4.4Z",
    eyes: { cx: 12, cy: 14, tilt: 0 },
  },
] as const;

export const BOT_AVATAR_EXPRESSIONS: readonly { id: BotAvatarExpression; label: string }[] = [
  { id: "calm", label: "Calm" },
  { id: "happy", label: "Happy" },
  { id: "curious", label: "Curious" },
  { id: "wink", label: "Wink" },
] as const;

export type BotAvatarColorDef = {
  id: BotAvatarColor;
  label: string;
  /** SVG body fill (CSS color or token). */
  fill: string;
  /** Circular swatch fill in the picker. */
  swatch: string;
  /** Base color mixed softly into large preview backdrops. */
  tint: string;
  /** Hex color used in standalone exported data URIs. */
  bgHex: string;
};

const DEFAULT_COLOR: BotAvatarColorDef = {
  id: "ivory",
  label: "Ink",
  fill: "var(--octo-fg)",
  swatch: "var(--octo-fg)",
  tint: "var(--octo-fg)",
  bgHex: "1a1a1a",
};

export const BOT_AVATAR_COLORS: readonly BotAvatarColorDef[] = [
  DEFAULT_COLOR,
  { id: "rose", label: "Coral", fill: "#ff3b5c", swatch: "#ff3b5c", tint: "#ff3b5c", bgHex: "ff3b5c" },
  { id: "orange", label: "Tangerine", fill: "#ff731d", swatch: "#ff731d", tint: "#ff731d", bgHex: "ff731d" },
  { id: "amber", label: "Amber", fill: "#f0b429", swatch: "#f0b429", tint: "#f0b429", bgHex: "f0b429" },
  { id: "emerald", label: "Mint", fill: "#2fd18c", swatch: "#2fd18c", tint: "#2fd18c", bgHex: "2fd18c" },
  { id: "cyan", label: "Turquoise", fill: "#2fbfa0", swatch: "#2fbfa0", tint: "#2fbfa0", bgHex: "2fbfa0" },
  { id: "accent", label: "Sky", fill: "#3b93f0", swatch: "#3b93f0", tint: "#3b93f0", bgHex: "3b93f0" },
  { id: "violet", label: "Iris", fill: "#9b7bff", swatch: "#9b7bff", tint: "#9b7bff", bgHex: "9b7bff" },
  { id: "pink", label: "Pink", fill: "#ff4da6", swatch: "#ff4da6", tint: "#ff4da6", bgHex: "ff4da6" },
  { id: "slate", label: "Stone", fill: "#8a9099", swatch: "#8a9099", tint: "#8a9099", bgHex: "8a9099" },
] as const;

const SHAPE_MAP = new Map<BotAvatarShape, BotAvatarShapeDef>(BOT_AVATAR_SHAPES.map((s) => [s.id, s]));
const EXPRESSION_SET = new Set<BotAvatarExpression>(BOT_AVATAR_EXPRESSIONS.map((e) => e.id));
const COLOR_MAP = new Map<BotAvatarColor, BotAvatarColorDef>(BOT_AVATAR_COLORS.map((c) => [c.id, c]));

const LEGACY_MAP: Record<string, { shape: BotAvatarShape; expression: BotAvatarExpression }> = {
  orb: { shape: "circle", expression: "calm" },
  blob: { shape: "pebble", expression: "calm" },
  splat: { shape: "cloud", expression: "happy" },
  rect: { shape: "capsule", expression: "calm" },
  pebble: { shape: "pebble", expression: "calm" },
  diamond: { shape: "triangle", expression: "curious" },
  clover: { shape: "cloud", expression: "calm" },
  hex: { shape: "hex", expression: "calm" },
  circle: { shape: "circle", expression: "calm" },
  squircle: { shape: "squircle", expression: "calm" },
  capsule: { shape: "capsule", expression: "calm" },
  triangle: { shape: "triangle", expression: "calm" },
  cloud: { shape: "cloud", expression: "calm" },
  droplet: { shape: "droplet", expression: "calm" },
  bot: { shape: "pebble", expression: "calm" },
  sparkles: { shape: "droplet", expression: "happy" },
  terminal: { shape: "hex", expression: "curious" },
  radar: { shape: "circle", expression: "curious" },
  code: { shape: "squircle", expression: "calm" },
  cpu: { shape: "hex", expression: "calm" },
  globe: { shape: "cloud", expression: "happy" },
  shield: { shape: "triangle", expression: "calm" },
  mail: { shape: "capsule", expression: "calm" },
  book: { shape: "squircle", expression: "happy" },
};

const LEGACY_DICEBEAR_PREFIXES = new Set(["bottts-neutral", "shapes", "glass", "thumbs"]);

export const DEFAULT_BOT_AVATAR_ICON: BotAvatarIcon = "grok:pebble-calm";

function hashSpec(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function botAvatarShapeDef(shape: BotAvatarShape): BotAvatarShapeDef {
  return SHAPE_MAP.get(shape) ?? BOT_AVATAR_SHAPES[0]!;
}

/** Parses `grok:<shape>-<expression>`, `grok:<shape>`, named shapes, or deterministically upgrades legacy icons & DiceBear seeds. */
export function parseBotAvatarIcon(icon: string | undefined): { shape: BotAvatarShape; expression: BotAvatarExpression } {
  if (!icon) return { shape: "pebble", expression: "calm" };

  if (icon.startsWith("grok:")) {
    const rest = icon.slice(5);
    const dash = rest.indexOf("-");
    if (dash > 0) {
      const rawShape = rest.slice(0, dash) as BotAvatarShape;
      const rawExpr = rest.slice(dash + 1) as BotAvatarExpression;
      if (SHAPE_MAP.has(rawShape) && EXPRESSION_SET.has(rawExpr)) {
        return { shape: rawShape, expression: rawExpr };
      }
    } else if (SHAPE_MAP.has(rest as BotAvatarShape)) {
      return { shape: rest as BotAvatarShape, expression: "calm" };
    }
    return { shape: "pebble", expression: "calm" };
  }

  const mapped = LEGACY_MAP[icon];
  if (mapped) return mapped;

  const colon = icon.indexOf(":");
  if (colon > 0 && LEGACY_DICEBEAR_PREFIXES.has(icon.slice(0, colon))) {
    const h = hashSpec(icon);
    const shape = BOT_AVATAR_SHAPES[h % BOT_AVATAR_SHAPES.length]!.id;
    const expression = BOT_AVATAR_EXPRESSIONS[(h >>> 4) % BOT_AVATAR_EXPRESSIONS.length]!.id;
    return { shape, expression };
  }

  return { shape: "pebble", expression: "calm" };
}

export function formatBotAvatarIcon(shape: BotAvatarShape, expression: BotAvatarExpression = "calm"): BotAvatarIcon {
  const validShape = SHAPE_MAP.has(shape) ? shape : "pebble";
  const validExpr = EXPRESSION_SET.has(expression) ? expression : "calm";
  return `grok:${validShape}-${validExpr}`;
}

export function randomBotAvatarSpec(current?: { icon?: BotAvatarIcon; color?: BotAvatarColor }): { icon: BotAvatarIcon; color: BotAvatarColor } {
  const curParsed = current?.icon ? parseBotAvatarIcon(current.icon) : null;
  const shapes = BOT_AVATAR_SHAPES.map((s) => s.id);
  const exprs = BOT_AVATAR_EXPRESSIONS.map((e) => e.id);
  const colors = BOT_AVATAR_COLORS.map((c) => c.id);

  for (let attempt = 0; attempt < 6; attempt++) {
    const shape = shapes[Math.floor(Math.random() * shapes.length)] ?? "pebble";
    const expr = exprs[Math.floor(Math.random() * exprs.length)] ?? "calm";
    const color = colors[Math.floor(Math.random() * colors.length)] ?? "violet";
    const nextIcon = formatBotAvatarIcon(shape, expr);
    if (!curParsed || shape !== curParsed.shape || expr !== curParsed.expression || color !== current?.color) {
      return { icon: nextIcon, color };
    }
  }
  return { icon: formatBotAvatarIcon("droplet", "happy"), color: "orange" };
}

export function botAvatarColorDef(color: BotAvatarColor | undefined): BotAvatarColorDef {
  return (color ? COLOR_MAP.get(color) : undefined) ?? DEFAULT_COLOR;
}

export function botAvatarEyeElementsSvg(expression: BotAvatarExpression, cx: number, cy: number): string {
  switch (expression) {
    case "calm":
      return (
        `<rect x="${cx - 4}" y="${cy - 2.4}" width="2.4" height="4.8" rx="1.2" fill="black"/>` +
        `<rect x="${cx + 1.6}" y="${cy - 2.4}" width="2.4" height="4.8" rx="1.2" fill="black"/>`
      );
    case "happy":
      return (
        `<path d="M${cx - 4.7} ${cy + 0.6}A2 2.3 0 0 1 ${cx - 0.9} ${cy + 0.6}" stroke="black" stroke-width="2.1" stroke-linecap="round" fill="none"/>` +
        `<path d="M${cx + 0.9} ${cy + 0.6}A2 2.3 0 0 1 ${cx + 4.7} ${cy + 0.6}" stroke="black" stroke-width="2.1" stroke-linecap="round" fill="none"/>`
      );
    case "curious":
      return (
        `<rect x="${cx - 3.3}" y="${cy - 2.4}" width="2.3" height="4.8" rx="1.15" fill="black"/>` +
        `<rect x="${cx + 1.8}" y="${cy - 2.9}" width="2.2" height="4.5" rx="1.1" fill="black"/>`
      );
    case "wink":
      return (
        `<rect x="${cx - 4}" y="${cy - 2.4}" width="2.4" height="4.8" rx="1.2" fill="black"/>` +
        `<path d="M${cx + 1.1} ${cy + 0.4}A1.9 2 0 0 1 ${cx + 4.7} ${cy + 0.4}" stroke="black" stroke-width="2.1" stroke-linecap="round" fill="none"/>`
      );
  }
}

const MAX_CACHE = 256;
const uriCache = new Map<string, string>();

/** Returns a cached pure-SVG `data:image/svg+xml;utf8,...` URI using `<mask>` cut-out eyes (LRU bounded to 256 entries). */
export function botAvatarDataUri(icon: BotAvatarIcon | undefined, color: BotAvatarColor | undefined): string {
  const { shape, expression } = parseBotAvatarIcon(icon);
  const { bgHex } = botAvatarColorDef(color);
  const key = `${shape}:${expression}:${bgHex}`;
  const hit = uriCache.get(key);
  if (hit !== undefined) {
    uriCache.delete(key);
    uriCache.set(key, hit);
    return hit;
  }
  const shapeDef = botAvatarShapeDef(shape);
  const { cx, cy, tilt } = shapeDef.eyes;
  const eyes = botAvatarEyeElementsSvg(expression, cx, cy);
  const bodyTransform = shapeDef.transform ? ` transform="${shapeDef.transform}"` : "";
  const eyeGroup = tilt ? `<g transform="rotate(${tilt} ${cx} ${cy})">${eyes}</g>` : eyes;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">` +
    `<defs><mask id="e"><rect width="24" height="24" fill="white"/>${eyeGroup}</mask></defs>` +
    `<g mask="url(#e)"><path d="${shapeDef.body}"${bodyTransform} fill="#${bgHex}"/></g>` +
    `</svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  if (uriCache.size >= MAX_CACHE) {
    const oldest = uriCache.keys().next().value;
    if (oldest !== undefined) uriCache.delete(oldest);
  }
  uriCache.set(key, uri);
  return uri;
}

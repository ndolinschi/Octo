import { createAvatar } from "@dicebear/core";
import * as botttsNeutral from "@dicebear/bottts-neutral";
import * as glass from "@dicebear/glass";
import * as shapes from "@dicebear/shapes";
import * as thumbs from "@dicebear/thumbs";
import type { BotAvatarColor, BotAvatarIcon, BotAvatarStyle } from "@octo/agent-client";

type BotAvatarStyleDef = {
  id: BotAvatarStyle;
  label: string;
  seeds: readonly string[];
};

export const BOT_AVATAR_STYLES: readonly BotAvatarStyleDef[] = [
  {
    id: "bottts-neutral",
    label: "Robots",
    seeds: ["nova", "orbit", "pixel", "pulse", "spark", "kilo", "echo", "zen"],
  },
  {
    id: "shapes",
    label: "Shapes",
    seeds: ["prism", "facet", "orbit", "mosaic", "vector", "grid", "kite", "arc"],
  },
  {
    id: "glass",
    label: "Glass",
    seeds: ["aurora", "mist", "lumen", "halo", "bloom", "drift", "gleam", "dusk"],
  },
  {
    id: "thumbs",
    label: "Thumbs",
    seeds: ["sunny", "rover", "pip", "milo", "juno", "coco", "finn", "boba"],
  },
] as const;

type BotAvatarColorDef = {
  id: BotAvatarColor;
  label: string;
  /** CSS color used for the circular swatch preview. */
  swatch: string;
  /** 6-digit hex (without `#`) passed to DiceBear `backgroundColor`. */
  bgHex: string;
};

const DEFAULT_COLOR: BotAvatarColorDef = {
  id: "ivory",
  label: "Zinc",
  swatch: "#d4d4d8",
  bgHex: "52525b",
};

export const BOT_AVATAR_COLORS: readonly BotAvatarColorDef[] = [
  DEFAULT_COLOR,
  { id: "violet", label: "Violet", swatch: "#8b5cf6", bgHex: "7c3aed" },
  { id: "amber", label: "Amber", swatch: "#d97706", bgHex: "b45309" },
  { id: "emerald", label: "Mint", swatch: "#10b981", bgHex: "059669" },
  { id: "cyan", label: "Cyan", swatch: "#06b6d4", bgHex: "0891b2" },
  { id: "accent", label: "Cobalt", swatch: "#5b7cf6", bgHex: "4f46e5" },
  { id: "rose", label: "Coral", swatch: "#f43f5e", bgHex: "e11d48" },
  { id: "slate", label: "Slate", swatch: "#64748b", bgHex: "475569" },
] as const;

const COLOR_MAP = new Map<BotAvatarColor, BotAvatarColorDef>(BOT_AVATAR_COLORS.map((c) => [c.id, c]));
const STYLE_SET = new Set<BotAvatarStyle>(BOT_AVATAR_STYLES.map((s) => s.id));
const SEED_RE = /^[A-Za-z0-9_-]{1,48}$/;

const LEGACY_MAP: Record<string, { style: BotAvatarStyle; seed: string }> = {
  orb: { style: "bottts-neutral", seed: "nova" },
  splat: { style: "bottts-neutral", seed: "spark" },
  blob: { style: "bottts-neutral", seed: "orbit" },
  rect: { style: "bottts-neutral", seed: "pixel" },
  pebble: { style: "bottts-neutral", seed: "pulse" },
  diamond: { style: "shapes", seed: "prism" },
  clover: { style: "shapes", seed: "mosaic" },
  hex: { style: "shapes", seed: "facet" },
  bot: { style: "bottts-neutral", seed: "nova" },
  sparkles: { style: "bottts-neutral", seed: "spark" },
  terminal: { style: "bottts-neutral", seed: "kilo" },
  radar: { style: "shapes", seed: "orbit" },
  code: { style: "bottts-neutral", seed: "pixel" },
  cpu: { style: "shapes", seed: "grid" },
  globe: { style: "glass", seed: "aurora" },
  shield: { style: "shapes", seed: "prism" },
  mail: { style: "thumbs", seed: "rover" },
  book: { style: "glass", seed: "lumen" },
};

export const DEFAULT_BOT_AVATAR_ICON: BotAvatarIcon = "bottts-neutral:nova";

/** Parses a `<style>:<seed>` spec or deterministically maps a legacy icon name to a DiceBear style and seed. */
export function parseBotAvatarIcon(icon: string | undefined): { style: BotAvatarStyle; seed: string } {
  if (!icon) return { style: "bottts-neutral", seed: "nova" };
  const idx = icon.indexOf(":");
  if (idx > 0) {
    const rawStyle = icon.slice(0, idx) as BotAvatarStyle;
    const rawSeed = icon.slice(idx + 1);
    if (STYLE_SET.has(rawStyle) && SEED_RE.test(rawSeed)) {
      return { style: rawStyle, seed: rawSeed };
    }
  }
  return LEGACY_MAP[icon] ?? { style: "bottts-neutral", seed: "nova" };
}

export function formatBotAvatarIcon(style: BotAvatarStyle, seed: string): BotAvatarIcon {
  const clean = seed.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48) || "nova";
  return `${style}:${clean}`;
}

export function randomBotAvatarSeed(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "b";
  for (let i = 0; i < 6; i++) {
    out += chars[Math.floor(Math.random() * chars.length)] ?? "a";
  }
  return out;
}

export function botAvatarColorDef(color: BotAvatarColor | undefined): BotAvatarColorDef {
  return (color ? COLOR_MAP.get(color) : undefined) ?? DEFAULT_COLOR;
}

const MAX_CACHE = 256;
const uriCache = new Map<string, string>();

function generateSvgDataUri(style: BotAvatarStyle, seed: string, bgHex: string): string {
  const opts = { seed, backgroundColor: [bgHex], radius: 0 };
  switch (style) {
    case "bottts-neutral":
      return createAvatar(botttsNeutral, opts).toDataUri();
    case "shapes":
      return createAvatar(shapes, opts).toDataUri();
    case "glass":
      return createAvatar(glass, opts).toDataUri();
    case "thumbs":
      return createAvatar(thumbs, opts).toDataUri();
  }
}

/** Returns a cached `data:image/svg+xml;utf8,...` URI generated offline by DiceBear (LRU bounded to 256 entries). */
export function botAvatarDataUri(icon: BotAvatarIcon | undefined, color: BotAvatarColor | undefined): string {
  const { style, seed } = parseBotAvatarIcon(icon);
  const { bgHex } = botAvatarColorDef(color);
  const key = `${style}:${seed}:${bgHex}`;
  const hit = uriCache.get(key);
  if (hit !== undefined) {
    uriCache.delete(key);
    uriCache.set(key, hit);
    return hit;
  }
  const uri = generateSvgDataUri(style, seed, bgHex);
  if (uriCache.size >= MAX_CACHE) {
    const oldest = uriCache.keys().next().value;
    if (oldest !== undefined) uriCache.delete(oldest);
  }
  uriCache.set(key, uri);
  return uri;
}

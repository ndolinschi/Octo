import type { BotAvatarIcon } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_STYLES,
  DEFAULT_BOT_AVATAR_ICON,
  botAvatarColorDef,
  botAvatarDataUri,
  formatBotAvatarIcon,
  parseBotAvatarIcon,
  randomBotAvatarSeed,
} from "./botAvatar";

const LEGACY_ICONS: readonly BotAvatarIcon[] = [
  "orb",
  "splat",
  "blob",
  "rect",
  "pebble",
  "diamond",
  "clover",
  "hex",
  "bot",
  "sparkles",
  "terminal",
  "radar",
  "code",
  "cpu",
  "globe",
  "shield",
  "mail",
  "book",
];

test("parseBotAvatarIcon parses valid DiceBear specs and maps all legacy icons deterministically", () => {
  assert.deepEqual(parseBotAvatarIcon("bottts-neutral:nova"), { style: "bottts-neutral", seed: "nova" });
  assert.deepEqual(parseBotAvatarIcon("shapes:prism_01"), { style: "shapes", seed: "prism_01" });
  assert.deepEqual(parseBotAvatarIcon("glass:aurora-2"), { style: "glass", seed: "aurora-2" });
  assert.deepEqual(parseBotAvatarIcon("thumbs:sunny"), { style: "thumbs", seed: "sunny" });
  assert.deepEqual(parseBotAvatarIcon(DEFAULT_BOT_AVATAR_ICON), { style: "bottts-neutral", seed: "nova" });

  // Every legacy shape & icon name maps cleanly to a supported DiceBear style + valid seed.
  const validStyles = new Set(BOT_AVATAR_STYLES.map((s) => s.id));
  for (const legacy of LEGACY_ICONS) {
    const parsed = parseBotAvatarIcon(legacy);
    assert.ok(validStyles.has(parsed.style), `legacy icon ${legacy} mapped to unsupported style ${parsed.style}`);
    assert.match(parsed.seed, /^[A-Za-z0-9_-]{1,48}$/);
  }

  // Missing or invalid specs fall back safely.
  assert.deepEqual(parseBotAvatarIcon(undefined), { style: "bottts-neutral", seed: "nova" });
  assert.deepEqual(parseBotAvatarIcon("unknown:foo"), { style: "bottts-neutral", seed: "nova" });
  assert.deepEqual(parseBotAvatarIcon("bottts-neutral:bad seed!"), { style: "bottts-neutral", seed: "nova" });
  assert.deepEqual(parseBotAvatarIcon(`bottts-neutral:${"a".repeat(49)}`), { style: "bottts-neutral", seed: "nova" });
});

test("formatBotAvatarIcon sanitizes and truncates seeds, and randomBotAvatarSeed produces valid seeds", () => {
  assert.equal(formatBotAvatarIcon("glass", "aurora-1"), "glass:aurora-1");
  assert.equal(formatBotAvatarIcon("shapes", "a b/c!"), "shapes:abc");
  assert.equal(formatBotAvatarIcon("thumbs", "!!!"), "thumbs:nova");
  assert.equal(formatBotAvatarIcon("bottts-neutral", "x".repeat(60)), `bottts-neutral:${"x".repeat(48)}`);

  const seed = randomBotAvatarSeed();
  assert.match(seed, /^[A-Za-z0-9_-]{1,48}$/);
  assert.deepEqual(parseBotAvatarIcon(formatBotAvatarIcon("bottts-neutral", seed)), {
    style: "bottts-neutral",
    seed,
  });
});

test("botAvatarColorDef resolves every known color and falls back to default on undefined", () => {
  assert.equal(botAvatarColorDef(undefined).id, "ivory");
  for (const color of BOT_AVATAR_COLORS) {
    assert.equal(botAvatarColorDef(color.id).id, color.id);
    assert.match(color.bgHex, /^[0-9a-f]{6}$/);
  }
});

test("botAvatarDataUri generates cached offline SVG data URIs across styles, colors, and cache eviction", () => {
  for (const style of BOT_AVATAR_STYLES) {
    const firstSeed = style.seeds[0];
    assert.ok(firstSeed);
    const icon = formatBotAvatarIcon(style.id, firstSeed);
    const uri = botAvatarDataUri(icon, "violet");
    assert.ok(uri.startsWith("data:image/svg+xml;utf8,"), `expected SVG data URI for ${style.id}`);
    assert.equal(botAvatarDataUri(icon, "violet"), uri);
  }

  for (const color of BOT_AVATAR_COLORS) {
    const uri = botAvatarDataUri("bottts-neutral:nova", color.id);
    assert.ok(uri.startsWith("data:image/svg+xml;utf8,"), `expected SVG data URI for color ${color.id}`);
  }

  // Exercise bounded LRU cache (> 256 unique keys) and verify deterministic output across evictions.
  const hotIcon: BotAvatarIcon = "bottts-neutral:hot_seed";
  const hotUri = botAvatarDataUri(hotIcon, "emerald");
  for (let i = 0; i < 270; i++) {
    const uri = botAvatarDataUri(`shapes:evict_${i}`, "slate");
    assert.ok(uri.startsWith("data:image/svg+xml;utf8,"));
  }
  assert.equal(botAvatarDataUri(hotIcon, "emerald"), hotUri);
});

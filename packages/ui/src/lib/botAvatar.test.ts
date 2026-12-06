import type { BotAvatarIcon } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_EXPRESSIONS,
  BOT_AVATAR_SHAPES,
  DEFAULT_BOT_AVATAR_ICON,
  botAvatarColorDef,
  botAvatarDataUri,
  botAvatarShapeDef,
  formatBotAvatarIcon,
  parseBotAvatarIcon,
  randomBotAvatarSpec,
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
  "circle",
  "squircle",
  "capsule",
  "triangle",
  "cloud",
  "droplet",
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
  "bottts-neutral:nova",
  "shapes:prism_01",
  "glass:aurora-2",
  "thumbs:sunny",
];

test("parseBotAvatarIcon parses grok specs and maps all legacy icons & DiceBear specs deterministically", () => {
  assert.deepEqual(parseBotAvatarIcon(DEFAULT_BOT_AVATAR_ICON), { shape: "pebble", expression: "calm" });
  assert.deepEqual(parseBotAvatarIcon("grok:droplet-happy"), { shape: "droplet", expression: "happy" });
  assert.deepEqual(parseBotAvatarIcon("grok:squircle-curious"), { shape: "squircle", expression: "curious" });
  assert.deepEqual(parseBotAvatarIcon("grok:cloud"), { shape: "cloud", expression: "calm" });

  assert.equal(BOT_AVATAR_SHAPES.length, 8);
  assert.equal(BOT_AVATAR_EXPRESSIONS.length, 4);
  const validShapes = new Set(BOT_AVATAR_SHAPES.map((s) => s.id));
  const validExpressions = new Set(BOT_AVATAR_EXPRESSIONS.map((e) => e.id));

  for (const legacy of LEGACY_ICONS) {
    const parsed = parseBotAvatarIcon(legacy);
    assert.ok(validShapes.has(parsed.shape), `legacy icon ${legacy} mapped to unsupported shape ${parsed.shape}`);
    assert.ok(validExpressions.has(parsed.expression), `legacy icon ${legacy} mapped to unsupported expression ${parsed.expression}`);
  }

  // Deterministic across repeated parses of legacy DiceBear specs
  assert.deepEqual(parseBotAvatarIcon("shapes:prism_01"), parseBotAvatarIcon("shapes:prism_01"));

  // Missing or invalid specs fall back safely.
  assert.deepEqual(parseBotAvatarIcon(undefined), { shape: "pebble", expression: "calm" });
  assert.deepEqual(parseBotAvatarIcon("unknown:foo"), { shape: "pebble", expression: "calm" });
  assert.deepEqual(parseBotAvatarIcon("grok:unknown-calm"), { shape: "pebble", expression: "calm" });
});

test("formatBotAvatarIcon and randomBotAvatarSpec produce valid specs and colors", () => {
  assert.equal(formatBotAvatarIcon("droplet", "happy"), "grok:droplet-happy");
  assert.equal(formatBotAvatarIcon("pebble"), "grok:pebble-calm");

  const next = randomBotAvatarSpec({ icon: DEFAULT_BOT_AVATAR_ICON, color: "ivory" });
  const parsed = parseBotAvatarIcon(next.icon);
  assert.ok(BOT_AVATAR_SHAPES.some((s) => s.id === parsed.shape));
  assert.ok(BOT_AVATAR_EXPRESSIONS.some((e) => e.id === parsed.expression));
  assert.ok(BOT_AVATAR_COLORS.some((c) => c.id === next.color));
});

test("botAvatarColorDef resolves all 10 Grok Bot colors and shape defs carry geometry", () => {
  assert.equal(BOT_AVATAR_COLORS.length, 10);
  assert.equal(botAvatarColorDef(undefined).id, "ivory");
  for (const color of BOT_AVATAR_COLORS) {
    assert.equal(botAvatarColorDef(color.id).id, color.id);
    assert.match(color.bgHex, /^[0-9a-f]{6}$/);
  }
  for (const shape of BOT_AVATAR_SHAPES) {
    const def = botAvatarShapeDef(shape.id);
    assert.ok(def.body.length > 10);
    assert.ok(def.eyes.cx > 6 && def.eyes.cx < 18);
    assert.ok(def.eyes.cy > 6 && def.eyes.cy < 18);
  }
});

test("botAvatarDataUri generates cached pure-SVG cut-out data URIs across shapes, expressions, and cache eviction", () => {
  for (const shape of BOT_AVATAR_SHAPES) {
    for (const expr of BOT_AVATAR_EXPRESSIONS) {
      const icon = formatBotAvatarIcon(shape.id, expr.id);
      const uri = botAvatarDataUri(icon, "violet");
      assert.ok(uri.startsWith("data:image/svg+xml;utf8,"), `expected SVG data URI for ${icon}`);
      assert.ok(decodeURIComponent(uri).includes("<mask "), `expected <mask> cut-out eyes for ${icon}`);
      assert.equal(botAvatarDataUri(icon, "violet"), uri);
    }
  }

  for (const color of BOT_AVATAR_COLORS) {
    const uri = botAvatarDataUri(DEFAULT_BOT_AVATAR_ICON, color.id);
    assert.ok(uri.startsWith("data:image/svg+xml;utf8,"));
  }

  const hotIcon: BotAvatarIcon = "grok:droplet-happy";
  const hotUri = botAvatarDataUri(hotIcon, "emerald");
  for (let i = 0; i < 270; i++) {
    const shape = BOT_AVATAR_SHAPES[i % BOT_AVATAR_SHAPES.length]!.id;
    const expr = BOT_AVATAR_EXPRESSIONS[i % BOT_AVATAR_EXPRESSIONS.length]!.id;
    const color = BOT_AVATAR_COLORS[i % BOT_AVATAR_COLORS.length]!.id;
    botAvatarDataUri(formatBotAvatarIcon(shape, expr), color);
  }
  assert.equal(botAvatarDataUri(hotIcon, "emerald"), hotUri);
});

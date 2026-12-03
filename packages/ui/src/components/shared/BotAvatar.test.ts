import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BotAvatar, BotAvatarPicker } from "./BotAvatar";

test("BotAvatar renders DiceBear SVG data URI, normalizes legacy icons, and maps status glyph dots", () => {
  const legacy = renderToStaticMarkup(createElement(BotAvatar, { icon: "splat", color: "violet", size: 20, glyph: "working" }));
  assert.match(legacy, /data-bot-avatar="bottts-neutral:spark"/);
  assert.match(legacy, /<img src="data:image\/svg\+xml;utf8,/);
  assert.match(legacy, /width="20" height="20"/);
  assert.match(legacy, /\bbg-accent\b/);

  const idle = renderToStaticMarkup(createElement(BotAvatar, { icon: "shapes:prism", color: "emerald", size: 16, glyph: null }));
  assert.match(idle, /data-bot-avatar="shapes:prism"/);
  assert.doesNotMatch(idle, /\bbg-(accent|warn|err|fg-3)\b/);

  const failed = renderToStaticMarkup(createElement(BotAvatar, { icon: "glass:aurora", color: "rose", size: 16, glyph: "failed" }));
  assert.match(failed, /\bbg-err\b/);
  assert.match(failed, /\bsize-1\.5\b/);
});

test("BotAvatarPicker renders 4 style tabs, Shuffle button, 8 preset tiles, and 8 circular color swatches with px-0!", () => {
  const out = renderToStaticMarkup(
    createElement(BotAvatarPicker, {
      icon: "bottts-neutral:customseed",
      color: "emerald",
      onChangeIcon: () => {},
      onChangeColor: () => {},
    }),
  );

  assert.match(out, /data-bot-avatar-picker/);
  for (const label of ["Robots", "Shapes", "Glass", "Thumbs"]) {
    assert.match(out, new RegExp(`>${label}<`));
  }
  assert.match(out, /aria-label="Shuffle avatar"/);

  // 8 preset radio tiles + 8 circular color swatch radio buttons = 16 role="radio" buttons.
  const presets = out.match(/size-9! px-0!/g) ?? [];
  assert.equal(presets.length, 8);
  const swatches = out.match(/size-6! rounded-full! px-0!/g) ?? [];
  assert.equal(swatches.length, 8);

  // When a shuffled seed is not one of the 8 presets, the first preset stays focusable (tabIndex=0) for keyboard navigation.
  assert.match(out, /aria-label="Robots nova"[^>]*tabIndex="0"/i);
});

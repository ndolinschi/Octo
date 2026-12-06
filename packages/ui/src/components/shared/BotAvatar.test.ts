import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BotAvatar, BotAvatarPicker } from "./BotAvatar";

test("BotAvatar renders frameless Grok SVG with cut-out eye mask, normalizes legacy icons, and maps status dots", () => {
  const legacy = renderToStaticMarkup(createElement(BotAvatar, { icon: "splat", color: "violet", size: 20, glyph: "working" }));
  assert.match(legacy, /data-bot-avatar="cloud:happy"/);
  assert.match(legacy, /<svg viewBox="0 0 24 24" width="20" height="20"/);
  assert.match(legacy, /<mask id=/);
  assert.doesNotMatch(legacy, /ring-white\/10/);
  assert.doesNotMatch(legacy, /data:image\/svg\+xml/);
  assert.doesNotMatch(legacy, /<radialGradient/);
  assert.match(legacy, /\bbg-accent\b/);

  const large = renderToStaticMarkup(createElement(BotAvatar, { icon: "grok:droplet-happy", color: "orange", size: 36, glyph: null }));
  assert.match(large, /data-bot-avatar="droplet:happy"/);
  assert.match(large, /<radialGradient/);
  assert.doesNotMatch(large, /\bbg-(accent|warn|err|fg-3)\b/);

  const failed = renderToStaticMarkup(createElement(BotAvatar, { icon: "shapes:prism", color: "rose", size: 16, glyph: "failed" }));
  assert.match(failed, /\bbg-err\b/);
  assert.match(failed, /\bsize-1\.5\b/);
});

test("BotAvatarPicker renders 4 expression tabs, Shuffle button, 8 shape tiles, and 10 circular color swatches", () => {
  const out = renderToStaticMarkup(
    createElement(BotAvatarPicker, {
      icon: "grok:pebble-calm",
      color: "emerald",
      onChangeIcon: () => {},
      onChangeColor: () => {},
    }),
  );

  assert.match(out, /data-bot-avatar-picker/);
  assert.match(out, /rounded-xl shadow-card/);
  assert.doesNotMatch(out, /\brounded-lg\b/);
  for (const label of ["Calm", "Happy", "Curious", "Wink"]) {
    assert.match(out, new RegExp(`>${label}<`));
  }
  assert.match(out, /aria-label="Shuffle avatar"/);

  // 8 shape preset radio tiles + 10 circular color swatch radio buttons carry explicit data attributes so phone CSS leaves Segmented tabs untouched.
  const presetAttrs = out.match(/data-avatar-preset=""/g) ?? [];
  assert.equal(presetAttrs.length, 8);
  const presets = out.match(/\bsize-8 px-0!/g) ?? [];
  assert.equal(presets.length, 8);
  assert.doesNotMatch(out, /\bsize-9!/);

  const swatchAttrs = out.match(/data-avatar-swatch=""/g) ?? [];
  assert.equal(swatchAttrs.length, 10);
  const swatches = out.match(/\bsize-6 rounded-full! px-0!/g) ?? [];
  assert.equal(swatches.length, 10);
  assert.doesNotMatch(out, /\bsize-6!/);

  assert.match(out, /aria-label="Pebble"[^>]*tabIndex="0"/i);
});

test("styles.css exempts avatar preset and swatch buttons on phone without clamping Segmented radios", () => {
  const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf8");
  assert.match(css, /:not\(\[role="switch"\], \[data-avatar-preset\], \[data-avatar-swatch\]\)/);
  assert.doesNotMatch(css, /\[data-phone\] \[data-bot-avatar-picker\] \[role="radio"\]/);
});

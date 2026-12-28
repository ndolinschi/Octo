#!/usr/bin/env node
/**
 * Pairing/offline UI screenshots for @octo/web (no harness). Requires production preview:
 *   pnpm --filter @octo/web build && pnpm --filter @octo/web exec vite preview --host 127.0.0.1 --port 4174
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const pw = createRequire(import.meta.url)("playwright");

const BASE = process.env.WEB_PREVIEW_URL ?? "http://127.0.0.1:4174/";
const OUT = process.env.OCTO_ARTIFACTS ?? "/opt/cursor/artifacts";

const shots = [
  { file: "after-03-web-pairing-offline.png", width: 390, height: 844, theme: "dark" },
  { file: "after-03b-web-pairing-desktop.png", width: 1280, height: 800, theme: "dark" },
];

async function assertPairingUi(page) {
  await page.waitForFunction(
    () => {
      const root = document.getElementById("root");
      if (!root || root.getBoundingClientRect().height <= 400) return false;
      const t = document.body.innerText;
      return t.includes("Connect to your computer") || t.includes("Connecting") || t.includes("Cannot reach Octo");
    },
    { timeout: 15_000 },
  );
  const rootH = await page.evaluate(() => document.getElementById("root")?.getBoundingClientRect().height ?? 0);
  const text = await page.evaluate(() => document.body.innerText.trim());
  if (rootH <= 400) throw new Error(`#root height too small: ${rootH}`);
  if (!text) throw new Error("no visible text on pairing screen");
  return rootH;
}

const browser = await pw.chromium.launch();
try {
  for (const s of shots) {
    const ctx = await browser.newContext({
      viewport: { width: s.width, height: s.height },
      colorScheme: s.theme,
    });
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: "networkidle" });
    const rootH = await assertPairingUi(page);
    await page.screenshot({ path: join(OUT, s.file) });
    console.log(`${s.file}: ok (#root ${Math.round(rootH)}px)`);
    await ctx.close();
  }
} finally {
  await browser.close();
}
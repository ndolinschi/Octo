#!/usr/bin/env node
/** Shift+Tab mode chip: readable accents and stable width while cycling. */
import { launchBrowser, newContext } from "./browser.mjs";

const BASE = (process.argv.includes("--url") ? process.argv[process.argv.indexOf("--url") + 1] : "http://localhost:1420").replace(/\/$/, "");
const browser = await launchBrowser();
try {
const ctx = await newContext(browser, { viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
const page = await ctx.newPage();
await page.addInitScript(() => {
  try {
    localStorage.setItem("octo.theme", "dark");
    localStorage.setItem("octo.sidebarView", "tree");
  } catch {
    /* */
  }
});
await page.goto(`${BASE}/?demo=1`, { waitUntil: "domcontentloaded" });
const projects = page.locator('nav[aria-label="Projects"] a');
await projects.first().waitFor({ timeout: 15000 });
const href = await page.evaluate(() => {
  for (const a of document.querySelectorAll('nav[aria-label="Projects"] a[href^="#/p/"]')) {
    if (a.textContent.includes("Atlas")) return a.getAttribute("href").match(/^#\/p\/[^/]+/)[0];
  }
  return null;
});
if (!href) throw new Error("Atlas not found");
await page.evaluate((h) => (window.location.hash = h.slice(h.indexOf("#"))), href);
await page.locator("[data-composer]").first().waitFor({ timeout: 30000 });
const area = page.locator("[data-composer] textarea").first();
await area.waitFor({ timeout: 10000 });
await area.click();
const chip = page.locator('[data-chip="mode"]');
await chip.waitFor({ timeout: 10000 });
const widths = [];
for (let i = 0; i < 6; i++) {
  widths.push(await chip.evaluate((el) => el.getBoundingClientRect().width));
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(80);
}
const min = Math.min(...widths);
const max = Math.max(...widths);
if (max - min > 2) {
  console.error(`mode-indicator: width drift ${min}..${max}px (widths=${widths.join(",")})`);
  throw new Error("mode-indicator: width drift");
}
const label = await chip.getAttribute("aria-label");
if (!label || !label.includes("Mode")) {
  console.error(`mode-indicator: missing aria-label on chip (${label})`);
  throw new Error("mode-indicator: missing aria-label");
}
console.log("mode-indicator: ok");
} finally {
  await browser.close();
}
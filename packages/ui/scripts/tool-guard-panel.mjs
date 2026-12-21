#!/usr/bin/env node
/** Tool Guard: seeded blocked list opens from the composer indicator. */
import { launchBrowser, newContext } from "./browser.mjs";

const BASE = (process.argv.includes("--url") ? process.argv[process.argv.indexOf("--url") + 1] : "http://localhost:1420").replace(/\/$/, "");
const browser = await launchBrowser();
try {
const ctx = await newContext(browser, { viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
const page = await ctx.newPage();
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
await page.locator("[data-tool-guard-indicator]").waitFor({ timeout: 15000 });
await page.locator("[data-tool-guard-indicator]").click();
await page.locator("[data-tool-guard-panel]").waitFor({ timeout: 5000 });
const tools = await page.locator("[data-tool-guard-list]").locator("li").count();
if (tools < 2) {
  console.error(`tool-guard-panel: expected demo blocked rows, got ${tools}`);
  throw new Error("tool-guard-panel: insufficient rows");
}
const hasBash = await page.getByText("bash", { exact: false }).first().isVisible();
if (!hasBash) {
  console.error("tool-guard-panel: missing bash row");
  throw new Error("tool-guard-panel: missing bash row");
}
const overlap = await page.evaluate(() => {
  const reason = document.querySelector("[data-tool-guard-reason]");
  const time = document.querySelector("[data-tool-guard-time]");
  if (!reason || !time) return true;
  const a = reason.getBoundingClientRect();
  const b = time.getBoundingClientRect();
  return a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5;
});
if (overlap) {
  console.error("tool-guard-panel: reason/time bounding boxes overlap");
  throw new Error("tool-guard-panel: reason/time overlap");
}
console.log("tool-guard-panel: ok");
} finally {
  await browser.close();
}
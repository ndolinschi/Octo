#!/usr/bin/env node
/** Shift+Tab mode chip: cycles the modes and never cuts a mode's name. */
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
  // Every mode's name fits its chip: a cut name reads as another mode.
  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    const cut = await chip.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [el, ...el.querySelectorAll("*")].some((n) => {
        const r = n.getBoundingClientRect();
        return (
          r.width > 0 &&
          ((n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== "visible") || r.left < box.left - 1 || r.right > box.right + 1)
        );
      });
    });
    const name = await chip.getAttribute("aria-label");
    seen.add(name);
    if (cut) throw new Error(`mode-indicator: the name is cut (${name})`);
    await page.keyboard.press("Shift+Tab");
    await page.waitForTimeout(400);
  }
  if (seen.size < 3) throw new Error(`mode-indicator: Shift+Tab did not cycle (${[...seen].join(", ")})`);
  const label = await chip.getAttribute("aria-label");
  if (!label || !label.includes("Mode")) {
    console.error(`mode-indicator: missing aria-label on chip (${label})`);
    throw new Error("mode-indicator: missing aria-label");
  }
  console.log("mode-indicator: ok");
} finally {
  await browser.close();
}

#!/usr/bin/env node
/**
 * Captures mode chip and tool-guard panel screenshots for feedback UX verification.
 * Usage: node packages/ui/scripts/feedback-screenshots.mjs --url http://localhost:1420 --out /opt/cursor/artifacts --phase before|after
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, newContext, PHONE } from "./browser.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const BASE = opt("--url", "http://localhost:1420").replace(/\/$/, "");
const OUT = opt("--out", "/opt/cursor/artifacts");
const PHASE = opt("--phase", "after");
const PROJECT = opt("--project", "Atlas API");

mkdirSync(OUT, { recursive: true });

const browser = await launchBrowser();
/** `#/p/<id>` route prefix for the showcase project; reused on phone layouts without opening the sidebar. */
let projectHash = null;

async function openAtlas(page, theme) {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem("octo.theme", t);
      localStorage.setItem("octo.sidebarView", "tree");
    } catch {
      /* */
    }
  }, theme);
  await page.goto(`${BASE}/?demo=1`, { waitUntil: "domcontentloaded" });
  if (projectHash) {
    await page.evaluate((h) => {
      window.location.hash = h;
    }, projectHash);
    await page.locator("[data-composer]").first().waitFor({ state: "attached", timeout: 30000 });
    await page.waitForTimeout(800);
    return;
  }
  const projects = page.locator('nav[aria-label="Projects"] a');
  if (
    !(await projects
      .first()
      .waitFor({ state: "attached", timeout: 8000 })
      .then(
        () => true,
        () => false,
      ))
  ) {
    const show = page.getByRole("button", { name: "Show sidebar" }).first();
    if (await show.isVisible().catch(() => false)) await show.click();
  }
  await projects.first().waitFor({ state: "attached", timeout: 20000 });
  const href = await page.evaluate((name) => {
    for (const a of document.querySelectorAll('nav[aria-label="Projects"] a[href^="#/p/"]')) {
      const label = a.getAttribute("title") || a.textContent.trim();
      if (label.startsWith(name) || label.includes(name) || a.textContent.includes(name)) {
        const m = a.getAttribute("href").match(/^#\/p\/[^/]+/);
        if (m) return m[0];
      }
    }
    for (const a of document.querySelectorAll('nav[aria-label="Projects"] a[href^="#/p/"]')) {
      if (a.textContent.includes("Atlas")) {
        const m = a.getAttribute("href").match(/^#\/p\/[^/]+/);
        if (m) return m[0];
      }
    }
    return null;
  }, PROJECT);
  if (!href) throw new Error(`project ${PROJECT} not found`);
  projectHash = href;
  await page.evaluate((h) => {
    window.location.hash = h;
  }, projectHash);
  await page.locator("[data-composer]").first().waitFor({ timeout: 30000 });
  await page.waitForTimeout(800);
}

async function shotMode(page, file, viewport, theme) {
  const ctx = await newContext(browser, { viewport, colorScheme: theme });
  const p = await ctx.newPage();
  await openAtlas(p, theme);
  const chip = p.locator('[data-chip="mode"]').first();
  await chip.waitFor({ timeout: 10000 });
  await chip.screenshot({ path: join(OUT, file) });
  await ctx.close();
}

async function openAtlasToolGuard(page, theme, phone) {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem("octo.theme", t);
      localStorage.setItem("octo.sidebarView", "tree");
    } catch {
      /* */
    }
  }, theme);
  await page.goto(`${BASE}/?demo=1`, { waitUntil: "domcontentloaded" });
  const projects = page.locator('nav[aria-label="Projects"] a');
  if (
    phone &&
    !(await projects
      .first()
      .waitFor({ state: "attached", timeout: 4000 })
      .then(
        () => true,
        () => false,
      ))
  ) {
    const show = page.getByRole("button", { name: "Show sidebar" }).first();
    if (await show.isVisible().catch(() => false)) await show.click();
  }
  await projects.first().waitFor({ state: "attached", timeout: 20000 });
  const href = await page.evaluate(() => {
    for (const a of document.querySelectorAll('nav[aria-label="Projects"] a[href^="#/p/"]')) {
      if (a.textContent.includes("Atlas")) return a.getAttribute("href").match(/^#\/p\/[^/]+/)[0];
    }
    return null;
  });
  if (!href) throw new Error(`project ${PROJECT} not found for tool guard`);
  await page.evaluate((h) => (window.location.hash = h.slice(h.indexOf("#"))), href);
  await page.locator("[data-tool-guard-indicator]").waitFor({ timeout: 15000 });
}

async function shotToolGuard(page, file, viewport, theme, phone) {
  const ctx = await newContext(browser, { ...(phone ? PHONE : { viewport }), colorScheme: theme });
  const p = await ctx.newPage();
  if (phone) {
    await openAtlas(p, theme);
    await p.locator("[data-composer] textarea").first().click();
    if (PHASE !== "before") {
      await p.locator("[data-tool-guard-indicator]").first().waitFor({ state: "attached", timeout: 15000 });
      await p.evaluate(() => document.querySelector("[data-tool-guard-indicator]")?.click());
      await p
        .locator("[data-tool-guard-panel], [data-tool-guard-list]")
        .first()
        .waitFor({ state: "attached", timeout: 12000 })
        .catch(() => undefined);
      await p.waitForTimeout(500);
    }
    await p.screenshot({ path: join(OUT, file), fullPage: false });
    await ctx.close();
    return;
  }
  await openAtlasToolGuard(p, theme, false);
  const indicator = p.locator("[data-tool-guard-indicator]").first();
  const waitMs = PHASE === "before" ? 1500 : 15000;
  const has = await indicator
    .waitFor({ state: "attached", timeout: waitMs })
    .then(
      () => true,
      () => false,
    );
  if (has) {
    if (PHASE !== "before") {
      await p.locator("[data-tool-guard-indicator]").click();
      await p.locator("[data-tool-guard-panel]").first().waitFor({ state: "attached", timeout: 10000 });
      await p.waitForTimeout(300);
    }
    {
      const panel = p.locator("[data-tool-guard-panel], [data-tool-guard-indicator]").first();
      await (await panel.boundingBox()) ? panel.page().locator("[data-composer]").locator("..").first() : p.locator("body");
      await p.locator("[data-composer-row]").first().screenshot({ path: join(OUT, file.replace("panel", "row").replace("desktop", "composer-row")) }).catch(() => {});
      const box = p.locator("[data-tool-guard-panel]");
      if (await box.count()) {
        await box.first().screenshot({ path: join(OUT, file), force: true });
      } else {
        await indicator.screenshot({ path: join(OUT, file), force: true });
      }
    }
  } else {
    await p.locator("[data-composer-row]").first().screenshot({ path: join(OUT, file) });
  }
  await ctx.close();
}

if (PHASE === "before") {
  await shotMode(null, "before-mode-desktop.png", { width: 1440, height: 900 }, "dark");
  await shotToolGuard(null, "before-toolguard-desktop.png", { width: 1440, height: 900 }, "dark", false);
} else {
  await shotMode(null, "after-mode-desktop-dark.png", { width: 1440, height: 900 }, "dark");
  await shotMode(null, "after-mode-desktop-light.png", { width: 1440, height: 900 }, "light");
  const ctxPhone = await newContext(browser, { ...PHONE, colorScheme: "dark" });
  const pp = await ctxPhone.newPage();
  await openAtlas(pp, "dark");
  await pp.locator("[data-composer] textarea").first().click();
  await pp.keyboard.press("Shift+Tab");
  await pp.waitForTimeout(200);
  await pp.keyboard.press("Shift+Tab");
  await pp.waitForTimeout(200);
  await pp.locator("[data-composer]").screenshot({ path: join(OUT, "after-mode-phone-390.png") });
  await ctxPhone.close();

  await shotToolGuard(null, "after-toolguard-panel-desktop-dark.png", { width: 1440, height: 900 }, "dark", false);
  await shotToolGuard(null, "after-toolguard-panel-desktop-light.png", { width: 1440, height: 900 }, "light", false);
  await shotToolGuard(null, "after-toolguard-panel-phone-390.png", { width: 390, height: 844 }, "dark", true);
}

await browser.close();
console.log(`feedback-screenshots: ${PHASE} ok -> ${OUT}`);
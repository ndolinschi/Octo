#!/usr/bin/env node
/**
 * Phone (390×844): picking a session in the navigation drawer closes it and shows the conversation composer.
 *
 *   node packages/ui/scripts/phone-drawer.mjs [--url http://localhost:1420]
 *
 * Prints `phone-drawer: ok` or exits 1.
 */
import { launchBrowser, newContext, PHONE, isAbortedImport } from "./browser.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const BASE = opt("--url", "http://localhost:1420").replace(/\/$/, "");

const fail = (why) => {
  console.error(`phone-drawer: ${why}`);
  process.exit(1);
};

const browser = await launchBrowser();
const ctx = await newContext(browser, { ...PHONE, colorScheme: "dark" });
const page = await ctx.newPage();
page.on("pageerror", (e) => isAbortedImport(e.message) || fail(`page error: ${e.message}`));
await page.goto(`${BASE}/?demo=1&tabs=all`);
await page.locator("body").waitFor();
await page.waitForTimeout(1500);

const menu = page.getByRole("button", { name: /^(Show|Open) sidebar$|^Menu$/ }).first();
if (!(await menu.isVisible().catch(() => false))) fail("sidebar toggle not found");
await menu.click();
const drawer = page.getByRole("dialog", { name: "Sidebar" });
await drawer.waitFor({ state: "visible", timeout: 8000 });

const session = page.locator("a[href*='/s/']").filter({ visible: true }).first();
if (!(await session.isVisible().catch(() => false))) fail("no visible session link in drawer");
await session.click();
await drawer.waitFor({ state: "hidden", timeout: 8000 });
await page.locator("main").waitFor({ state: "visible", timeout: 8000 });
await page
  .locator("#octo-composer, #octo-composer-float, [data-conv]")
  .first()
  .waitFor({ state: "visible", timeout: 15_000 })
  .catch(() => fail("conversation or composer not visible after session pick"));

const inert = await page.evaluate(() => document.querySelector("main")?.hasAttribute("inert") ?? false);
if (inert) fail("main still inert after drawer closed");

await ctx.close();
await browser.close();
console.log("phone-drawer: ok");
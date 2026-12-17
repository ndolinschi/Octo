/**
 * iPad/iOS shell (non-phone): [data-app-root] must match the viewport height; collapsing sidebar computer
 * sections must not shrink the shell. Needs the iOS Vite host with demo data.
 *
 *   node packages/ui/scripts/ios-shell-height.mjs --url http://127.0.0.1:1440
 *   node packages/ui/scripts/ios-shell-height.mjs --url http://127.0.0.1:1440 --query demo=parallel
 */
import { launchBrowser, newContext } from "./browser.mjs";

const argv = process.argv.slice(2);
const opt = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : fallback;
};

const base = opt("--url", "http://127.0.0.1:1440").replace(/\/$/, "");
const query = opt("--query", "demo=parallel");
const width = Number(opt("--width", "1440"));
const height = Number(opt("--height", "900"));

async function shellMetrics(page) {
  return page.evaluate(() => {
    const app = document.querySelector("[data-app-root]");
    const r = app?.getBoundingClientRect();
    return {
      docScrollH: document.documentElement.scrollHeight,
      innerH: window.innerHeight,
      appH: r?.height ?? 0,
      appBottom: r?.bottom ?? 0,
    };
  });
}

async function assertShell(page, label) {
  const m = await shellMetrics(page);
  const ok =
    Math.abs(m.appH - m.innerH) <= 1 &&
    Math.abs(m.appBottom - m.innerH) <= 1 &&
    m.docScrollH <= m.innerH + 1;
  if (!ok) {
    console.error(`${label}: expected shell ${m.innerH}px, got app ${m.appH}px bottom ${m.appBottom}px scroll ${m.docScrollH}px`);
    process.exitCode = 1;
    return false;
  }
  return true;
}

const browser = await launchBrowser();
const ctx = await newContext(browser, { viewport: { width, height }, colorScheme: "dark" });
const page = await ctx.newPage();
await page.goto(`${base}/?${query}`, { waitUntil: "networkidle" });
await page.waitForSelector("[data-app-root]", { timeout: 60_000 });
await page.waitForTimeout(2000);

let ok = await assertShell(page, "expanded");
const chevron = page.locator('[data-computer-section] button[aria-expanded="true"]').first();
if ((await chevron.count()) > 0) {
  await chevron.click();
  await page.waitForTimeout(500);
  ok = (await assertShell(page, "collapsed")) && ok;
}

await browser.close();
if (process.exitCode) {
  console.error("ios-shell-height: failed");
} else {
  console.log("ios-shell-height: ok");
}
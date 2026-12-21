#!/usr/bin/env node
/**
 * Stress render benchmark (100-turn demo): React commit counts (`?bench=renders`), interaction latency, TBT, and long tasks.
 *
 *   node packages/ui/scripts/render-perf.mjs [--url http://localhost:1420] [--browser chromium] [--runs 3] [--no-profiler]
 *
 * Opens `?demo=1&bench=renders#/p/prj_000t` (Stress test). Scenarios: steady typing in the composer, switching to Files and
 * back, scrolling up 15 steps in the transcript. Prints JSON lines for each run and a summary median.
 */
import { BROWSER, launchBrowser, newContext, isAbortedImport } from "./browser.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const BASE = opt("--url", "http://localhost:1420").replace(/\/$/, "");
const runsArg = Number(opt("--runs", "3"));
if (!Number.isFinite(runsArg) || runsArg <= 0 || !Number.isInteger(runsArg)) {
  console.error("render-perf: --runs must be a positive integer");
  process.exit(2);
}
const RUNS = runsArg;
const NO_PROFILER = argv.includes("--no-profiler");

const fail = (why) => {
  console.error(`render-perf: could not drive the page: ${why}`);
  process.exit(2);
};

const SETUP_OBS = () => {
  window.__perf = { longTasks: [], typingMs: [], tabSwitchMs: [], scrollMs: [] };
  try {
    const po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.duration >= 50) window.__perf.longTasks.push(e.duration);
      }
    });
    po.observe({ type: "longtask", buffered: true });
  } catch {
    /* Chromium only */
  }
};

const tbt = (tasks) => tasks.reduce((a, d) => a + Math.max(0, d - 50), 0);

const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

const browser = await launchBrowser().catch((e) => fail(`${BROWSER}: ${String(e).split("\n")[0]}`));
const runResults = [];
const allPageErrors = [];

for (let run = 0; run < RUNS; run++) {
  const ctx = await newContext(browser, { viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(SETUP_OBS);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => {
    if (isAbortedImport(e.message)) return;
    const msg = String(e.message).slice(0, 120);
    errors.push(msg);
    allPageErrors.push(msg);
  });
  const url = `${BASE}/?demo=1${NO_PROFILER ? "" : "&bench=renders"}#/p/prj_000t`;
  await page.goto(url).catch((e) => fail(String(e).split("\n")[0]));
  await page
    .waitForFunction(() => document.querySelectorAll("section[data-turn-key]").length > 50, null, { timeout: 25000 })
    .catch(() => fail("Stress test did not load"));
  await page.waitForTimeout(3000);
  if (!NO_PROFILER) {
    await page.waitForFunction(() => window.__octoBench, null, { timeout: 5000 }).catch(() => fail("bench hook missing"));
  }

  if (!NO_PROFILER) await page.evaluate(() => window.__octoBench?.reset());
  const profilerBefore = NO_PROFILER ? {} : await page.evaluate(() => window.__octoBench?.snapshot() ?? {});
  const composer = page.locator("textarea#octo-composer, textarea#octo-composer-float").first();
  await composer.click({ timeout: 5000 }).catch((e) => fail(String(e)));
  const typingSamples = [];
  await page.evaluate(() => {
    window.__perf.longTasks = [];
  });
  for (let i = 0; i < 30; i++) {
    const chunk = `Line ${i}: render perf typing probe.\n`;
    const t0 = Date.now();
    await composer.fill(chunk);
    await page.waitForTimeout(0);
    typingSamples.push(Date.now() - t0);
  }
  const profilerAfter = NO_PROFILER ? {} : await page.evaluate(() => window.__octoBench?.snapshot() ?? {});
  const typingLongTasks = await page.evaluate(() => [...window.__perf.longTasks]);
  const profilerCommits = {};
  if (!NO_PROFILER) {
    for (const k of new Set([...Object.keys(profilerBefore), ...Object.keys(profilerAfter)])) {
      profilerCommits[k] = (profilerAfter[k] ?? 0) - (profilerBefore[k] ?? 0);
    }
  }
  const sortedTyping = [...typingSamples].sort((a, b) => a - b);
  const typing = {
    typingLatencyP50Ms: sortedTyping[Math.floor(sortedTyping.length / 2)] ?? 0,
    profilerCommits,
    longTasks: typingLongTasks,
  };
  await page.evaluate(() => {
    window.__perf.longTasks = [];
  });
  const filesT0 = Date.now();
  await page.getByRole("button", { name: /Open a tab/i }).click();
  await page.getByText("Files", { exact: true }).click();
  await page.waitForTimeout(600);
  const filesLongTasks = await page.evaluate(() => [...window.__perf.longTasks]);
  const files = { ms: Date.now() - filesT0, longTasks: filesLongTasks };
  await page.evaluate(() => {
    window.__perf.longTasks = [];
  });
  const chatStrip = page.locator("[data-strip] button").first();
  await chatStrip.click();
  await page.waitForTimeout(400);
  const scroll = await page
    .evaluate((steps) => {
      const s = [...document.querySelectorAll(".overflow-y-auto")].find((e) => e.querySelector("section[data-turn-key]"));
      if (!s) throw new Error("transcript scroller not found");
      window.__perf.longTasks = [];
      const t0 = performance.now();
      for (let i = 0; i < steps; i++) {
        s.scrollTop = Math.max(0, s.scrollTop - 400);
      }
      return new Promise((res) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            res({ ms: performance.now() - t0, longTasks: [...window.__perf.longTasks] });
          });
        });
      });
    }, 15)
    .catch((e) => fail(String(e)));

  const row = {
    run: run + 1,
    typingLatencyP50Ms: typing.typingLatencyP50Ms,
    tabSwitchMs: files.ms,
    scrollMs: scroll.ms,
    profilerCommits: typing.profilerCommits,
    longTasks: typing.longTasks.length + files.longTasks.length + scroll.longTasks.length,
    tbtMs: tbt([...typing.longTasks, ...files.longTasks, ...scroll.longTasks]),
  };
  runResults.push(row);
  console.log(JSON.stringify({ event: "run", ...row }));
  if (errors.length) console.error("render-perf: page errors:", errors.join("; "));
  await ctx.close();
}

const summary = {
  event: "summary",
  runs: RUNS,
  typingLatencyP50Ms: median(runResults.map((r) => r.typingLatencyP50Ms)),
  tabSwitchMs: median(runResults.map((r) => r.tabSwitchMs)),
  scrollMs: median(runResults.map((r) => r.scrollMs)),
  longTasks: median(runResults.map((r) => r.longTasks)),
  tbtMs: median(runResults.map((r) => r.tbtMs)),
  profilerCommits: runResults[runResults.length - 1]?.profilerCommits ?? {},
};
console.log(JSON.stringify(summary));
await browser.close();
if (allPageErrors.length) {
  console.error(`render-perf: page errors (${allPageErrors.length}):`, [...new Set(allPageErrors)].join("; "));
  process.exit(1);
}
console.log("render-perf: ok");
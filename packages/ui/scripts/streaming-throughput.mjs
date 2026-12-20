#!/usr/bin/env node
/**
 * Stream 9: reproducible headless Chromium stress for SSE-style `message.delta` throughput (demo bridge + real UI path).
 *
 * Opens `?demo=empty&streamBench=1`, floods 800 deltas at ~150/s with Markdown tables and fenced code, and measures:
 * median FPS, long tasks (>50 ms), total blocking time (TBT), and ms from last delta to settled paint.
 *
 *   node packages/ui/scripts/streaming-throughput.mjs [--url http://localhost:1420] [--compare]
 *     [--chunks 800] [--rate 150] [--tokens 1000]
 *
 * With `--compare`, runs legacy unbatched mode (`streamLegacy=1`) then optimized (default batching) and prints a table.
 * Prints `streaming-throughput: ok` on success. Exit 1 on metric regression vs built-in budgets, 2 on drive errors.
 */
import { launchBrowser, newContext, isAbortedImport } from "./browser.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(
    "node packages/ui/scripts/streaming-throughput.mjs [--url http://localhost:1420] [--compare] [--chunks 800] [--rate 150] [--tokens 1000]",
  );
  process.exit(0);
}

function parsePosInt(flag, raw, fallback) {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    console.error(`streaming-throughput: ${flag} must be a positive integer (got ${JSON.stringify(raw)})`);
    process.exitCode = 2;
    throw new Error(`invalid ${flag}`);
  }
  return n;
}

function parseRate(raw, fallback) {
  const n = Number(raw ?? fallback);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
    console.error(`streaming-throughput: --rate must be a non-negative integer (got ${JSON.stringify(raw)})`);
    process.exitCode = 2;
    throw new Error("invalid --rate");
  }
  return n;
}

const BASE = opt("--url", "http://localhost:1420").replace(/\/$/, "");
const COMPARE = argv.includes("--compare");
let CHUNKS;
let RATE;
let TOKENS;
try {
  CHUNKS = parsePosInt("--chunks", opt("--chunks", "800"), 800);
  TOKENS = parsePosInt("--tokens", opt("--tokens", "1000"), 1000);
  RATE = parseRate(opt("--rate", "150"), 150);
} catch {
  process.exit(process.exitCode || 2);
}

const BUDGET = {
  fpsMedian: 55,
  longTaskCount: 12,
  longTaskMaxMs: 120,
  tbtMs: 350,
  settleMs: 900,
};

/** Installs rAF FPS sampling and PerformanceObserver for long tasks in the page. */
const INSTALL = () => {
  window.__streamPerf?.po?.disconnect();
  window.__streamPerf = {
    frames: 0,
    lastFrame: performance.now(),
    fps: [],
    longTasks: [],
    tbt: 0,
    done: false,
    settleAt: null,
    floodEndAt: null,
    floodWallMs: null,
    runStart: performance.now(),
    po: null,
  };
  const perf = window.__streamPerf;
  const sampleFps = (t) => {
    if (perf.done) return;
    const dt = t - perf.lastFrame;
    perf.lastFrame = t;
    if (dt > 0) perf.fps.push(1000 / dt);
    perf.frames += 1;
    requestAnimationFrame(sampleFps);
  };
  requestAnimationFrame(sampleFps);
  try {
    const po = new PerformanceObserver((list) => {
      const since = perf.runStart;
      for (const e of list.getEntries()) {
        if (e.startTime < since || e.duration <= 50) continue;
        perf.longTasks.push({ start: e.startTime, duration: e.duration });
        perf.tbt += e.duration - 50;
      }
    });
    po.observe({ type: "longtask" });
    perf.po = po;
  } catch {
    /* no longtask support */
  }
  return perf;
};

/** Resets per-run counters without dropping buffered longtask entries before the observer delivers them. */
const RESET_RUN = () => {
  const p = window.__streamPerf;
  if (!p) return;
  try {
    p.po?.takeRecords();
  } catch {
    /* ignore */
  }
  p.runStart = performance.now();
  p.floodEndAt = null;
  p.settleAt = null;
  p.done = false;
  p.fps = [];
  p.longTasks = [];
  p.tbt = 0;
  p.floodWallMs = null;
};

const DISCONNECT_OBSERVER = () => {
  const p = window.__streamPerf;
  if (!p?.po) return;
  try {
    p.po.takeRecords();
  } catch {
    /* ignore */
  }
  p.po.disconnect();
  p.po = null;
};

async function openBench(page, legacy) {
  const q = `demo=empty&streamBench=1&tabs=all${legacy ? "&streamLegacy=1" : ""}`;
  await page.goto(`${BASE}/?${q}`, { waitUntil: "domcontentloaded" });
  assertNoPageErrors();
  const projects = page.locator('nav[aria-label="Projects"] a');
  if (
    !(await projects
      .first()
      .waitFor({ state: "attached", timeout: 5000 })
      .then(
        () => true,
        () => false,
      ))
  ) {
    await page
      .getByRole("button", { name: /sidebar/i })
      .first()
      .click();
  }
  await page.waitForFunction(() => window.__octoStreamBench?.projectId, null, { timeout: 30000 });
  assertNoPageErrors();
  await page.evaluate(() => {
    const id = window.__octoStreamBench?.projectId;
    if (!id) throw new Error("stream bench project id missing");
    window.location.hash = `#/p/${id}`;
  });
  await page.locator("[data-column]").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(1200);
  assertNoPageErrors();
}

async function runOnce(page) {
  const hasPerf = await page.evaluate(() => Boolean(window.__streamPerf));
  if (!hasPerf) await page.evaluate(INSTALL);
  else await page.evaluate(RESET_RUN);
  assertNoPageErrors();
  await page.evaluate(
    async ({ chunks, rate, tokens }) => {
      window.__octoStreamBench.reset();
      const t0 = performance.now();
      await window.__octoStreamBench.flood({ chunks, chunkRate: rate, tokens, finalize: true });
      window.__streamPerf.floodEndAt = performance.now();
      window.__streamPerf.floodWallMs = window.__streamPerf.floodEndAt - t0;
    },
    { chunks: CHUNKS, rate: RATE, tokens: TOKENS },
  );
  assertNoPageErrors();
  await page.waitForFunction(() => !document.querySelector("[data-streaming]"), null, { timeout: 20000 });
  assertNoPageErrors();
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)));
      }),
  );
  assertNoPageErrors();
  const metrics = await page.evaluate(() => {
    const p = window.__streamPerf;
    p.done = true;
    p.settleAt = performance.now();
    const settleMs = p.floodEndAt !== null ? p.settleAt - p.floodEndAt : 0;
    const longMax = p.longTasks.reduce((m, e) => Math.max(m, e.duration), 0);
    const samples = p.fps.slice(-Math.min(p.fps.length, 600));
    const sorted = [...samples].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const fpsMedian = sorted.length === 0 ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return {
      fpsMedian,
      longTaskCount: p.longTasks.length,
      longTaskMaxMs: longMax,
      tbtMs: Math.round(p.tbt),
      settleMs: Math.round(settleMs),
      floodWallMs: Math.round(p.floodWallMs ?? 0),
    };
  });
  await page.evaluate(DISCONNECT_OBSERVER);
  assertNoPageErrors();
  return metrics;
}

function check(label, m) {
  const problems = [];
  if (m.fpsMedian < BUDGET.fpsMedian) problems.push(`${label}: median FPS ${m.fpsMedian.toFixed(1)} < ${BUDGET.fpsMedian}`);
  if (m.longTaskCount > BUDGET.longTaskCount) problems.push(`${label}: ${m.longTaskCount} long tasks > ${BUDGET.longTaskCount}`);
  if (m.longTaskMaxMs > BUDGET.longTaskMaxMs) problems.push(`${label}: worst long task ${m.longTaskMaxMs.toFixed(1)}ms > ${BUDGET.longTaskMaxMs}`);
  if (m.tbtMs > BUDGET.tbtMs) problems.push(`${label}: TBT ${m.tbtMs}ms > ${BUDGET.tbtMs}`);
  if (m.settleMs > BUDGET.settleMs) problems.push(`${label}: settle ${m.settleMs}ms > ${BUDGET.settleMs}`);
  return problems;
}

const pageErrors = [];

function attachPageErrors(page) {
  page.on("pageerror", (e) => {
    if (isAbortedImport(e.message)) return;
    pageErrors.push(String(e.message ?? e).slice(0, 500));
    process.exitCode = 2;
  });
}

function assertNoPageErrors() {
  if (pageErrors.length === 0) return;
  const msg = pageErrors[0];
  console.error(`streaming-throughput: could not drive the page: ${msg}`);
  throw new Error(msg);
}

const browser = await launchBrowser();
const results = {};
try {
  const ctx = await newContext(browser, { viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  attachPageErrors(page);

  if (COMPARE) {
    await openBench(page, true);
    results.legacy = await runOnce(page);
    await ctx.close();
    const ctx2 = await newContext(browser, { viewport: { width: 1440, height: 900 } });
    const page2 = await ctx2.newPage();
    attachPageErrors(page2);
    await openBench(page2, false);
    results.optimized = await runOnce(page2);
    await ctx2.close();
    console.log("\n| Metric | Legacy (no batch) | Optimized | Δ |");
    console.log("| --- | ---: | ---: | ---: |");
    const row = (k, fmt = (v) => v) => {
      const a = results.legacy[k];
      const b = results.optimized[k];
      const d = typeof a === "number" && typeof b === "number" ? fmt(b - a) : "—";
      console.log(`| ${k} | ${fmt(a)} | ${fmt(b)} | ${d} |`);
    };
    row("fpsMedian", (v) => v.toFixed(1));
    row("longTaskCount");
    row("longTaskMaxMs", (v) => v.toFixed(1));
    row("tbtMs");
    row("settleMs");
    row("floodWallMs");
    console.log("");
    const problems = [...check("optimized", results.optimized)];
    if (problems.length) {
      console.error(`streaming-throughput: FAIL\n  ${problems.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      console.log("streaming-throughput: ok (compare)");
    }
  } else {
    await openBench(page, false);
    results.optimized = await runOnce(page);
    const problems = check("run", results.optimized);
    if (problems.length) {
      console.error(`streaming-throughput: FAIL\n  ${problems.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(results.optimized, null, 2));
      console.log("streaming-throughput: ok");
    }
    await ctx.close();
  }
} catch (e) {
  if (!process.exitCode) {
    console.error(`streaming-throughput: could not drive the page: ${e.message ?? e}`);
    process.exitCode = 2;
  }
} finally {
  await browser.close();
}

if (process.exitCode) process.exit(process.exitCode);
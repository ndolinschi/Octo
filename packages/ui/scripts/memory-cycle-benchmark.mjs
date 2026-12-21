#!/usr/bin/env node
/**
 * Stress cycle for memory / DOM growth: drives `?demo=1&tabs=all` through Home, conversation, Review, Files,
 * Memory, Settings, and the command palette many times, then reports JS heap (CDP + performance.memory), DOM node count,
 * and scroll compositing cost.
 *
 *   node packages/ui/scripts/memory-cycle-benchmark.mjs --url http://localhost:1420 [--cycles 20] [--label before]
 *
 * Prints one JSON line to stdout and writes `memory-cycle-<label>.json` under --out (default /opt/cursor/artifacts).
 */
import fs from "node:fs";
import path from "node:path";
import { launchBrowser, newContext, isAbortedImport } from "./browser.mjs";

const argv = process.argv.slice(2);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};

const LABEL_PATTERN = /^[a-zA-Z0-9._-]+$/;

function parseLabel(raw) {
  if (raw.includes("..") || !LABEL_PATTERN.test(raw)) {
    console.error(`invalid --label "${raw}" (use letters, digits, ".", "_", "-"; no "..")`);
    process.exit(1);
  }
  return raw;
}

function parseCycles(raw) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`invalid --cycles "${raw}" (must be a positive integer)`);
    process.exit(1);
  }
  return n;
}

const BASE = opt("--url", "http://localhost:1420").replace(/\/$/, "");
const CYCLES = parseCycles(opt("--cycles", "20"));
const LABEL = parseLabel(opt("--label", "run"));
const OUT = path.resolve(opt("--out", "/opt/cursor/artifacts"));
const T = 12_000;

async function settle(page, ms = 400) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(ms);
}

async function bootstrapHrefs(page) {
  await page.locator('nav[aria-label="Projects"] a').first().waitFor({ timeout: T });
  return page.evaluate(() => {
    const hrefs = {};
    for (const a of document.querySelectorAll('nav[aria-label="Projects"] a[href^="#/p/"]')) {
      const label = a.getAttribute("title") || a.textContent?.trim() || "";
      if (label && !(label in hrefs)) hrefs[label] = a.getAttribute("href") ?? "";
    }
    return hrefs;
  });
}

async function goHome(page) {
  await page.waitForFunction(() => window.location.hash.startsWith("#/p/"), null, { timeout: T }).catch(() => undefined);
  await page.evaluate(() => {
    window.location.hash = "#/";
  });
  await settle(page, 400);
}

async function openProject(page, hrefs, name) {
  const href = hrefs[name];
  if (!href) throw new Error(`project "${name}" not in sidebar`);
  await page.evaluate((h) => {
    window.location.hash = h;
  }, href.startsWith("#") ? href : href.slice(href.indexOf("#")));
  await settle(page, 600);
}

async function openTool(page, toolKey, label) {
  const plus = page.locator("[data-tab-plus]:visible").last();
  if (!(await plus.count())) throw new Error('no "+" in tab strip');
  await plus.click({ timeout: T });
  const row = page.locator(`[role=option][data-picker-row="tool:${toolKey}"]`).first();
  await row.waitFor({ timeout: T });
  await row.click({ timeout: T });
  await settle(page, 600);
  if (label) await page.getByText(label, { exact: false }).first().waitFor({ timeout: T }).catch(() => undefined);
}

async function measure(page, cdp) {
  await cdp.send("HeapProfiler.collectGarbage");
  const heap = await cdp.send("Runtime.getHeapUsage");
  return page.evaluate(() => {
    const mem = performance.memory;
    let scrollMs = 0;
    const scroller =
      document.querySelector("[data-conv] [data-column]")?.parentElement ??
      [...document.querySelectorAll("main .overflow-y-auto")].find((el) => el.scrollHeight > el.clientHeight + 40);
    if (scroller instanceof HTMLElement) {
      const t0 = performance.now();
      const steps = 12;
      const delta = Math.max(40, Math.floor((scroller.scrollHeight - scroller.clientHeight) / steps));
      for (let i = 0; i < steps; i++) {
        scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + delta);
      }
      for (let i = 0; i < steps; i++) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop - delta);
      }
      scrollMs = performance.now() - t0;
    }
    return {
      domNodes: document.getElementsByTagName("*").length,
      jsHeapUsed: mem?.usedJSHeapSize ?? null,
      jsHeapTotal: mem?.totalJSHeapSize ?? null,
      scrollMs,
    };
  }).then((p) => ({
    ...p,
    cdpHeapUsed: heap.usedSize,
    cdpHeapTotal: heap.totalSize,
  }));
}

/** One lap through the main surfaces named in the memory audit. */
async function lap(page, hrefs) {
  await goHome(page);
  await openProject(page, hrefs, "Atlas API");
  await settle(page, 400);
  await openTool(page, "review", "Review");
  await settle(page, 300);
  await openTool(page, "files", "README");
  await settle(page, 300);
  await openTool(page, "memory", "Memory");
  await settle(page, 300);
  const settings = page.getByRole("button", { name: "Settings", exact: true }).first();
  if (await settings.isVisible().catch(() => false)) {
    await settings.click({ timeout: T });
    await settle(page, 400);
    await page.keyboard.press("Escape").catch(() => undefined);
  }
  await page.keyboard.press("Control+k").catch(() => page.keyboard.press("Meta+k"));
  const palette = page.locator("[data-command-palette]").first();
  if (await palette.isVisible({ timeout: 3000 }).catch(() => false)) {
    await page.keyboard.press("Escape");
    await settle(page, 200);
  }
}

let pageError = false;

const browser = await launchBrowser();
try {
  const ctx = await newContext(browser, { viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("octo.theme", "dark");
      localStorage.setItem("octo.sidebarView", "tree");
    } catch {
      /* ignore */
    }
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => {
    if (isAbortedImport(e.message)) return;
    pageError = true;
    console.error("pageerror:", e.message);
  });

  await page.goto(`${BASE}/?demo=1&tabs=all`, { waitUntil: "domcontentloaded" });
  await settle(page, 1200);
  const hrefs = await bootstrapHrefs(page);

  const cdp = await ctx.newCDPSession(page);
  const before = await measure(page, cdp);

  for (let i = 0; i < CYCLES; i++) {
    await lap(page, hrefs);
  }

  const after = await measure(page, cdp);

  const report = {
    label: LABEL,
    cycles: CYCLES,
    url: `${BASE}/?demo=1&tabs=all`,
    before,
    after,
    delta: {
      domNodes: after.domNodes - before.domNodes,
      jsHeapUsedMb: before.jsHeapUsed && after.jsHeapUsed ? (after.jsHeapUsed - before.jsHeapUsed) / (1024 * 1024) : null,
      cdpHeapUsedMb: (after.cdpHeapUsed - before.cdpHeapUsed) / (1024 * 1024),
      scrollMs: after.scrollMs - before.scrollMs,
    },
  };

  fs.mkdirSync(OUT, { recursive: true });
  const outFile = path.join(OUT, `memory-cycle-${LABEL}.json`);
  fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);

  console.log(`memory-cycle-benchmark: ${LABEL}`);
  console.log(`  dom: ${before.domNodes} → ${after.domNodes} (Δ ${report.delta.domNodes})`);
  console.log(
    `  cdp heap: ${(before.cdpHeapUsed / 1024 / 1024).toFixed(2)} → ${(after.cdpHeapUsed / 1024 / 1024).toFixed(2)} MiB (Δ ${report.delta.cdpHeapUsedMb.toFixed(2)} MiB)`,
  );
  if (report.delta.jsHeapUsedMb !== null) {
    console.log(`  perf.memory: Δ ${report.delta.jsHeapUsedMb.toFixed(2)} MiB`);
  }
  console.log(`  scroll pass: ${before.scrollMs.toFixed(1)} → ${after.scrollMs.toFixed(1)} ms (Δ ${report.delta.scrollMs.toFixed(1)} ms)`);
  console.log(`  wrote ${outFile}`);
} finally {
  await browser.close().catch(() => undefined);
}

if (pageError) process.exitCode = 1;
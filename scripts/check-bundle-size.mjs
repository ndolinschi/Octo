#!/usr/bin/env node
// Fails when the desktop or web app's initial JavaScript (gzip) or total dist size exceeds its budget.
// "Initial" = the entry chunk named in dist/index.html plus its static `modulepreload` chunks;
// lazily imported chunks (Monaco, the highlighter, demo fixtures) are counted in the total dist ceiling.
// Usage: node scripts/check-bundle-size.mjs [distDir]   (default: apps/desktop/dist, plus apps/web/dist when built)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

/**
 * Measured with this script on 2026-11-10, before the Q1 tooling pass: 208.77 kB (node zlib default level;
 * Vite's own reporter prints 202.88 kB for the entry chunk alone because it compresses differently).
 * Budget = measured + 3 kB. Raise it only with a reason in the commit message.
 *
 * Q4 (2026-11-11): the demo fixtures moved behind `@octo/ui/demo`, loaded with import() only for `?demo=`; the initial
 * chunk measured 195.09 kB (was 211.22 kB after Q3). Budget = measured + 0.6 kB.
 *
 * v6.3 part 1 (2026-11-11): 196.57 kB — agent-client's context / side-question / compaction types and reducer (+0.6 kB),
 * browser-grade tabs, state rings and the team line (+3.9 kB), less the project and settings dialogs moved to lazy
 * chunks (−3.0 kB). Budget raised by 1.1 kB to 196.8.
 * v6.3 part 2: the "+" tab picker, the all-tabs list, the model picker's list, the file view, Agents, Notes, the composer's
 * "+" menu, the comments control, the Markdown preview, sent comments, the agent header, tool details and the table frame
 * moved to lazy chunks (warmed 1.5 s after start): 190.1 kB with this pass's new code in (and the harness's newer
 * agent-client types). Budget lowered from 196.8 to measured + 3 = 193.1.
 *
 * Merge of the harness and UI branches (2026-11-11): 152.89 kB (the entry chunk shrank as more moved to lazy chunks).
 * Budget lowered from 193.1 to measured + 3 = 155.9.
 *
 * Batch 1 (2026-11-12): the top row now carries the tab strips, the status bar, the tab-fit plan, pinned project
 * commands and maximise; with the review and providers code lazy the entry measures 156.23 kB. The rule stays
 * "measured + 3" (the 3 kB had been used up to the last 0.04 kB): budget 159.2. The component-library migration
 * (decision 90) is expected to shrink the entry; lower the budget again when it does.
 *
 * Batch 2 (same day): nine branches at once (notes, memory sessions, usage tables, provider recheck, the new
 * primitives) put the entry at 159.63 kB, 0.43 over. Temporary ceiling 160.0 so the batch can be tested; batch 3
 * carries the task "entry back to 156.5 or less" (lazy primitives that only lazy screens use, agent-client methods
 * out of the entry) and lowers this again. Do not raise it further.
 *
 * Batch 3 (2026-11-12): merged tree with the parity screens measured 157.96 kB; tool lines and delegation cards
 * (`ToolGroup`, `DelegationGroup`: -2.0 kB; warmed with the Markdown chunk right after the first paint) and the
 * language-server session code in agent-client (`openLanguageServer` imports it on first use: -0.5 kB) moved to
 * their own chunks; the turn line and the budget tooltip cost +0.3. Entry 155.78 kB. Budget = measured + 1.0 = 156.8.
 * (Making `FloatingComposer` lazy made it WORSE, +2.7 kB: the bundler hoisted more shared modules into extra preloaded
 * chunks. Measure every move.)
 *
 * Batch 5 + sessions merge (2026-11-12): the merged tree measured 172.99 kB (the same toolchain measures commit ec4bc05 at
 * 157.28). Moved out of the entry: the sessions model (the tab title and "which session loads" stay in `lib/sessions/current`),
 * the error mapping (`lib/errors/plain`: only `words` stays; the failed-turn notice is its own `TurnBanner` chunk, the sidebar's
 * failure tooltip maps through `useReadable` on demand), the provider reasons, the tool vocabulary beyond `toolName`, the image
 * canvas work, the routing line, the pills band, the folder menu, the "unsaved edits" dialogs: 163.59 kB. Still above the old
 * budget because the sidebar rows, the live activity line, the composer's slash and image hooks and the sessions state are real
 * first-paint code now. Budget = measured + 1.0 = 164.6; the target of 158 stays open (next: slash/image hooks behind a first-use
 * import, the agent-client's session methods in a lazy chunk). Do not raise it further.
 *
 * Entry diet (2026-11-13): 163.59 -> 157.91 kB. Cuts, each measured on its own build: half of the HTTP client's methods
 * (notes, review, commands, memory, sessions' writes, secrets, plans, queue edits, uploads, export ...) moved to a lazily
 * imported `rare.ts` behind thin forwarders, warmed after the first paint (-0.97, and -0.54 for the second batch); the tab
 * drag tracking (`dragPress.ts`, first press at the latest, warmed too: -1.2); the tooltip layer (-0.92); exports that only
 * lazy chunks use, split out of modules the entry also imports because the bundler hoists a shared module whole into the
 * preloaded chunk (`modelsMore`, `toolsMore`: -1.05; `slashRows`, `matchMore`, `imagePlan`: -0.73; `orchestratorMore`,
 * `providersMore`: -0.25). Check for the same trap before adding a lazy-only export to a module the entry imports.
 * Budget = measured + 1.0 = 158.9; the 158.0 target is met.
 *
 * Browser tab + Design Mode (2026-11-16): BrowserTab (11.31 kB), demoPage/inspector (11.56 kB), designNotes serializer/parser
 * (1.58 kB), SentDesignNotes (1.25 kB), and DesignNotesControl (inside CommentsControl) all load in lazy chunks (~27 kB gzip
 * kept out of initial JS); first-paint entry carries only `browser:<id>` tab layout/info, `GLYPH.browser`, tab-strip pin/title
 * state, `openBrowser`, staged design-note count subscription, and `rare.ts` forwarders: 158.10 -> 160.01 kB gzip.
 * Budget = measured + 1.0 = 161.0.
 *
 * Performance pass 3 (2026-11-19): the integration tip measured 160.57 kB (0.43 of room); this pass's scroll work put 0.08 into
 * entry modules (the request-in-view store in `state/nav`, the bisection in `chat/turnTracking`). How turns and steps ended
 * (`isInterruption`, `stepState`, `turnHead`, `turnDurationMs`, `turnFailureText`, `spawnStatus`, `compactionSlots`,
 * `turnWarning`, the restart texts) moved from `lib/transcript` (which the entry imports for `buildTurns` and the request
 * summaries) to `lib/turnEnding`, read only by the transcript, tool-line and delegation chunks: 159.85 kB, 1.15 of room.
 * After merging the integration tip (compact folders, branch picker): 160.05 kB; the time separators (`formatSeparator`,
 * `needsSeparator`, read by the transcript, Changes and memory sessions) moved from `lib/format` to `lib/timeSeparator`:
 * 159.87 kB, 1.13 of room. Next candidates: `useLoginHint`, `useCopy`, the scroll spots, `useRequests`/`projectRowLines`. Budget unchanged.
 *
 * Production-readiness pass (2026-11-22): eager `watchStream` (removes SSE watchdog chunk-load failure window),
 * `seq` deduplication, `abortingReads` body-read deadline wrapping, `state.ts` deleted-session eviction & caps,
 * and `useModal` nested-overlay Escape fix added +0.99 kB to the entry (160.39 -> 161.38 kB gzip; meanwhile
 * `@octo/web` initial JS dropped from 184.69 kB across 77 chunks to 73.28 kB across 2 chunks via lazy `Remote` +
 * `$initial` coalescing). Budget = measured + 1.0 = 162.4.
 *
 * Plan tab (2026-11-27): `PlanTab` loads in its own lazy chunk; first-paint entry carries only `plan:<id>` tab
 * layout/info, `GLYPH.plan` (`ClipboardList`), `planTabs` tab-strip metadata cache, and `openPlan` (163.32 kB gzip).
 * Budget raised from 162.8 to 164.0.
 *
 * Persistent dock panel host (2026-11-29): `state/workspace/panelHost.ts` + Dock-level persistent panel host in `Dock.tsx`
 * keep mounted tabs (Browser iframes, terminals, Monaco file shells, chats) at permanent React keys and DOM positions across
 * strip reorders, cross-group moves, and splits so nothing remounts or reloads on drag (163.88 -> 164.77 kB gzip, +0.89 kB).
 * Budget raised from 164.0 to 165.5.
 *
 * Bots (native multi-instance Bot dock tabs, 2026-11-30): `BotTabView` (10.54 kB), `BotsSection` (5.24 kB),
 * `BotEditorSheet` (3.05 kB), `BotsSidebarSection` (2.99 kB), `bots.tsx` (2.37 kB), and `botsClient` (~25+ kB gzip
 * total) all load in lazy chunks; first-paint entry carries only `#/bots` route parsing (`lib/route.ts`), the lazy
 * `bots` Proxy in `client.ts`, lightweight `state/botTabs.ts` metadata cache, `bot:<id>` tab routing/deduplication
 * in `WorkspaceProvider`/`TabStrip`/`tabInfo`, bot-bound composer chips in `useOrchestratorComposer`, and lazy-mount
 * glue in `AppShell.tsx` (164.77 -> 166.67 kB gzip, +1.90 kB).
 * Budget = measured + ~0.8 = 167.5.
 *
 * Lazy project workspace (#68, 2026-12-01): the workspace and its panels left the entry (166.67 -> 122.67 kB gzip,
 * -44 kB). Budget lowered to measured + ~1.8 = 124.5 so the room is not spent unnoticed; raise it only with a
 * measurement written here.
 *
 * Worktree terminal/commands/LSP, Plans tab, Mermaid lazy chunks, and Session tab tints (2026-12-01): MermaidBlock
 * (5.32 kB), mermaid.core + diagram chunks, PlansPane, LimitsList, and sessionTints all load in lazy chunks; entry
 * carries only `@octo/agent-client` workspace_id / listPlans / queryString wiring, `PREFS.tabSessionTint`, `plans`
 * tab flag, and Rolldown's chunk table for the lazy Mermaid diagram chunks (122.67 -> 124.67 kB gzip).
 * Budget = measured + ~0.8 = 125.5.
 * Stage 2 bundle & app size pass (2026-12-14): fixed both `[INEFFECTIVE_DYNAMIC_IMPORT]` warnings (`fileBytes.ts` and
 * `remoteAccess.ts` split out of `index.ts`), curated `vscodeIcons` (1,719 -> 275 kB), stripped Mermaid `elk` +
 * `cose-bilkent` (−1.58 MB), switched Monaco to selective `editor.api` + `EditorWorker`/`JsonWorker` only (−8.75 MiB
 * workers + −210 kB `monaco`), and pre-gzipped `apps/web/dist/assets/*.{js,css}`.
 * Desktop: initial JS ~113.2 kB gzip (budget 125.5 kB), total dist 13.06 MB (was 25.13 MB; ceiling 14.0 MB).
 * Web: initial JS ~72.8 kB gzip (budget 80.0 kB), total dist 4.11 MB (was 24.86 MB; ceiling 4.6 MB).
 * iOS (@octo/ios): lazy-loads `WorkspaceShell` so initial JS only carries the Host Picker & Pairing flow (budget 80.0 kB),
 * while total dist carries the full Monaco/xterm/Mermaid workspace (budget 14.0 MB).
 */
const BUDGETS = {
  desktop: { initialKb: 125.5, totalMb: 14.0 },
  web: { initialKb: 80.0, totalMb: 4.6 },
  ios: { initialKb: 80.0, totalMb: 14.0 },
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const webDistDefault = path.join(root, "apps/web/dist");
const iosDistDefault = path.join(root, "apps/ios/dist");
const desktopDistDefault = path.join(root, "apps/desktop/dist");

function totalDistBytes(dir) {
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += totalDistBytes(full);
    else if (entry.isFile()) bytes += statSync(full).size;
  }
  return bytes;
}

function gzipSizeOf(dist, relFile) {
  const rawPath = path.join(dist, relFile);
  if (existsSync(rawPath)) return gzipSync(readFileSync(rawPath)).length;
  const gzPath = `${rawPath}.gz`;
  if (existsSync(gzPath)) return statSync(gzPath).size;
  throw new Error(`Missing initial chunk ${relFile} (and ${relFile}.gz) in ${dist}`);
}

function detectTarget(dist, files) {
  if (path.resolve(dist) === webDistDefault) return "web";
  if (/[\\/]web[\\/]dist$/.test(dist)) return "web";
  if (path.resolve(dist) === iosDistDefault) return "ios";
  if (/[\\/]ios[\\/]dist$/.test(dist)) return "ios";
  for (const file of files) {
    if (!existsSync(path.join(dist, file)) && existsSync(path.join(dist, `${file}.gz`))) return "web";
  }
  return "desktop";
}

function checkDist(dist) {
  const html = readFileSync(path.join(dist, "index.html"), "utf8");
  const files = new Set();
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    const isEntry = /<script\b[^>]*type="module"/.test(tag);
    const isPreload = /rel="modulepreload"/.test(tag);
    if (!isEntry && !isPreload) continue;
    const src = /(?:src|href)="([^"]+\.js)"/.exec(tag)?.[1];
    if (src !== undefined) files.add(src.replace(/^\.?\//, ""));
  }
  if (files.size === 0) {
    console.error(`No initial script found in ${path.join(dist, "index.html")}. Run the build first.`);
    process.exit(2);
  }

  const target = detectTarget(dist, files);
  const budget = BUDGETS[target];
  let initialBytes = 0;
  console.log(`[${target}] ${path.relative(root, dist) || dist}`);
  for (const file of files) {
    const gz = gzipSizeOf(dist, file);
    initialBytes += gz;
    console.log(`  ${file}  ${(gz / 1000).toFixed(2)} kB gzip`);
  }
  const initialKb = initialBytes / 1000;
  const totalBytes = totalDistBytes(dist);
  const totalMb = totalBytes / 1_000_000;
  console.log(`initial JS: ${initialKb.toFixed(2)} kB gzip (budget ${budget.initialKb.toFixed(2)} kB)`);
  console.log(`total dist: ${totalMb.toFixed(2)} MB (budget ${budget.totalMb.toFixed(2)} MB)`);

  let failed = false;
  if (initialKb > budget.initialKb) {
    console.error(`[${target}] Initial JS over budget by ${(initialKb - budget.initialKb).toFixed(2)} kB. Lazy-load the new code or raise the budget with a reason.`);
    failed = true;
  }
  if (totalMb > budget.totalMb) {
    console.error(`[${target}] Total dist over budget by ${(totalMb - budget.totalMb).toFixed(2)} MB. Trim large assets or raise the budget with a reason.`);
    failed = true;
  }
  return !failed;
}

const explicit = process.argv[2];
const dirs = explicit
  ? [path.resolve(explicit)]
  : [
      desktopDistDefault,
      ...(existsSync(path.join(webDistDefault, "index.html")) ? [webDistDefault] : []),
      ...(existsSync(path.join(iosDistDefault, "index.html")) ? [iosDistDefault] : []),
    ];
let ok = true;
for (const dir of dirs) {
  if (!checkDist(dir)) ok = false;
}
if (!ok) process.exit(1);

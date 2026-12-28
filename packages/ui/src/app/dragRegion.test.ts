import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("TitleBar renders a full-width h-bar drag backdrop", () => {
  const titleBar = read("../components/shell/TitleBar.tsx");
  assert.match(titleBar, /<div\b[^>]*data-title-bar[^>]*data-drag-region[^>]*h-bar/);
});

test("AppShell <main> is non-positioned so TitleBar sits above its gutters and non-tab cards clear the top bar", () => {
  const shell = read("./AppShell.tsx");
  const mainOpen = /<main\b[\s\S]*?>/.exec(shell)?.[0] ?? "";
  assert.ok(mainOpen.includes("pt-bar"), "main reserves pt-bar when no dock strip is mounted");
  assert.ok(!/\brelative\b/.test(mainOpen), "main must not be position:relative or it paints above z-0 [data-title-bar]");
  assert.match(shell, /renderBotCard[\s\S]*?botShown\s*&&\s*"mt-bar"/);
  assert.match(shell, /fallback=\{\s*<Panel className=\{cn\("flex-1", botShown && "mt-bar"\)\}>/);
  assert.match(shell, /fallback=\{\s*<Panel className="mt-bar flex-1">/);
});

test("MemoryRoute panel clears the top bar with mt-bar", () => {
  const memory = read("./MemoryRoute.tsx");
  assert.match(memory, /<Panel className="mt-bar flex-1">/);
});

test("Dock renders a top h-bar drag backdrop before groups and offsets the Divider fallback", () => {
  const dock = read("../components/dock/Dock.tsx");
  const dragBackdrop = dock.indexOf('data-drag-region className="absolute inset-x-0 top-0 h-bar phone:hidden"');
  const groupsMap = dock.indexOf("{groups.map(");
  assert.ok(dragBackdrop > 0 && groupsMap > dragBackdrop, "Dock drag backdrop sits before groups in DOM order");
  assert.match(dock, /fallback=\{<div className="mt-bar w-px shrink-0" \/>\}/);
});

test("Divider starts below the 40px tab strip so split-group gaps stay draggable", () => {
  const divider = read("../components/dock/Divider.tsx");
  assert.match(divider, /className="[^"]*\bmt-bar\b[^"]*cursor-col-resize/);
  // The hairline runs up beside the strip but takes no pointer there.
  assert.match(divider, /className="pointer-events-none absolute -top-bar bottom-0/);
  assert.doesNotMatch(divider, /className="absolute top-bar bottom-3/);
});

test("styles.css disables text selection on [data-drag-region]", () => {
  const css = read("../styles.css");
  assert.match(css, /\[data-drag-region\]\s*\{[^}]*user-select:\s*none;/);
});

test("styles.css anchors TitleBar and SidebarDrawer to --octo-safe-top on non-phone iOS/touch", () => {
  const css = read("../styles.css");
  assert.match(
    css,
    /:is\(:root\[data-ios\],\s*:root\[data-touch\]\):not\(\[data-phone\]\)\s+:is\(\[data-title-bar\],\s*header\[aria-label="Window"\]\)\s*\{[^}]*top:\s*var\(--octo-safe-top\);/,
  );
  assert.match(
    css,
    /:is\(:root\[data-ios\],\s*:root\[data-touch\]\):not\(\[data-phone\]\)\s+\[data-sidebar-drawer\]\s*\{[^}]*top:\s*calc\(var\(--spacing-bar\)\s*\+\s*var\(--octo-safe-top\)\);/,
  );
});

test("non-phone iOS/touch pins [data-app-root] to the visual viewport (100dvh frame)", () => {
  const css = read("../styles.css");
  assert.match(
    css,
    /:is\(:root\[data-ios\],\s*:root\[data-touch\]\):not\(\[data-phone\]\)\s+\[data-app-root\]\s*\{[^}]*position:\s*fixed;[^}]*height:\s*var\(--octo-vvh,\s*var\(--octo-frame\)\);/,
  );
  assert.match(
    css,
    /@supports\s*\(height:\s*100dvh\)\s*\{\s*:is\(:root\[data-ios\],\s*:root\[data-touch\]\):not\(\[data-phone\]\)\s*\{[^}]*--octo-frame:\s*100dvh;/,
  );
});

test("iOS uses compact TitleBar, IOS_CONTROLS_WIDTH in Dock, and omits desktop SidebarEdge and Cmd+K hint", () => {
  const titleBar = read("../components/shell/TitleBar.tsx");
  const dock = read("../components/dock/Dock.tsx");
  const sidebar = read("../components/shell/Sidebar.tsx");
  assert.match(titleBar, /shell === "ios"/);
  assert.match(dock, /IOS_CONTROLS_WIDTH/);
  assert.match(sidebar, /!phone && !ios/);
  assert.match(sidebar, /phone \|\| ios/);
});

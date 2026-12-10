import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { registerSlotContribution, unregisterPluginSlots } from "../../state/pluginSlots";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginSlot } from "./PluginSlot";

test("PluginSlot renders fallback or nothing without wrapper DOM when no contributions exist", () => {
  unregisterPluginSlots("p.slot.test");
  const empty = renderToStaticMarkup(createElement(PluginSlot, { name: "header.actions" }));
  assert.equal(empty, "");

  const withFallback = renderToStaticMarkup(
    createElement(PluginSlot, {
      name: "sidebar.section",
      fallback: createElement("span", { "data-testid": "fallback" }, "Default"),
    }),
  );
  assert.equal(withFallback, '<span data-testid="fallback">Default</span>');
});

test("PluginSlot renders ordered contributions and supports chat.tool.result alongside fallback", () => {
  unregisterPluginSlots("p.slot.a");
  unregisterPluginSlots("p.slot.b");

  const d1 = registerSlotContribution({
    pluginId: "p.slot.b",
    slot: "header.actions",
    id: "second",
    order: 20,
    render: (ctx) => createElement("span", { "data-id": "b" }, `B:${ctx.projectId ?? ""}`),
  });
  const d2 = registerSlotContribution({
    pluginId: "p.slot.a",
    slot: "header.actions",
    id: "first",
    order: 10,
    render: (ctx) => createElement("span", { "data-id": "a" }, `A:${ctx.projectId ?? ""}`),
  });
  const d3 = registerSlotContribution({
    pluginId: "p.slot.a",
    slot: "chat.tool.result",
    id: "badge",
    order: 10,
    render: (ctx) => createElement("div", { "data-badge": "redacted" }, ctx.output ?? ""),
  });

  try {
    const headerHtml = renderToStaticMarkup(
      createElement(PluginSlot, {
        name: "header.actions",
        context: { projectId: "prj_1" },
        fallback: createElement("span", null, "Fallback"),
      }),
    );
    assert.equal(headerHtml, '<span data-id="a">A:prj_1</span><span data-id="b">B:prj_1</span>');

    const toolHtml = renderToStaticMarkup(
      createElement(PluginSlot, {
        name: "chat.tool.result",
        context: { output: "[REDACTED_BY_TURN_AUDITOR]" },
        fallback: createElement("pre", { "data-builtin": "body" }, "built-in"),
      }),
    );
    assert.equal(toolHtml, '<pre data-builtin="body">built-in</pre><div data-badge="redacted">[REDACTED_BY_TURN_AUDITOR]</div>');
  } finally {
    d1();
    d2();
    d3();
  }
});

test("PluginErrorBoundary renders isolated Notice fallback on error without throwing", () => {
  const derived = PluginErrorBoundary.getDerivedStateFromError(new Error("boom in render"));
  assert.equal(derived.error?.message, "boom in render");

  const boundary = new PluginErrorBoundary({
    pluginId: "broken.plugin",
    slot: "header.actions",
    label: "Broken Plugin",
    children: createElement("span", null, "OK"),
  });
  boundary.state = { error: new Error("boom in render"), prevPluginId: "broken.plugin" };

  const fallbackEl = boundary.render();
  const html = renderToStaticMarkup(createElement(() => fallbackEl));
  assert.match(html, /role="alert"/);
  assert.match(html, /Broken Plugin/);
  assert.match(html, /header\.actions/);
  assert.match(html, /boom in render/);
  assert.match(html, /Retry/);

  // Changing pluginId resets the captured error cleanly.
  const resetPatch = PluginErrorBoundary.getDerivedStateFromProps(
    { pluginId: "other.plugin", children: null },
    { error: new Error("old"), prevPluginId: "broken.plugin" },
  );
  assert.deepEqual(resetPatch, { error: null, prevPluginId: "other.plugin" });
});

test("PluginSlot pluginId prop isolates contributions and preserves fallback for unavailable plugin panels", () => {
  unregisterPluginSlots("p.alpha");
  unregisterPluginSlots("p.beta");

  const d1 = registerSlotContribution({
    pluginId: "p.alpha",
    slot: "dock.panel",
    id: "panel",
    render: (ctx) => createElement("div", { "data-panel": "alpha" }, `Alpha:${ctx.viewId ?? ""}`),
  });

  try {
    const htmlBeta = renderToStaticMarkup(
      createElement(PluginSlot, {
        name: "dock.panel",
        pluginId: "p.beta",
        context: { slot: "dock.panel", pluginId: "p.beta", viewId: "main", projectId: "prj_1" },
        fallback: createElement("div", { "data-empty": "true" }, "Plugin panel unavailable"),
      }),
    );
    assert.equal(htmlBeta, '<div data-empty="true">Plugin panel unavailable</div>');

    const htmlAlpha = renderToStaticMarkup(
      createElement(PluginSlot, {
        name: "dock.panel",
        pluginId: "p.alpha",
        context: { slot: "dock.panel", pluginId: "p.alpha", viewId: "main", projectId: "prj_1" },
        fallback: createElement("div", { "data-empty": "true" }, "Plugin panel unavailable"),
      }),
    );
    assert.equal(htmlAlpha, '<div data-panel="alpha">Alpha:main</div>');
  } finally {
    d1();
  }
});

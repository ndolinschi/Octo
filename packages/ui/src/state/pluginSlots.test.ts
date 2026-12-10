import assert from "node:assert/strict";
import test from "node:test";
import { getSlotSnapshot, isExtensionSlotName, registerSlotContribution, subscribeSlot, subscribeSlots, unregisterPluginSlots } from "./pluginSlots";

test("isExtensionSlotName validates the six supported slot names", () => {
  for (const valid of ["sidebar.section", "header.actions", "chat.tool.result", "chat.turn.footer", "dock.panel", "settings.plugin"]) {
    assert.equal(isExtensionSlotName(valid), true, valid);
  }
  for (const invalid of ["", "header", "chat.message", "unknown.slot"]) {
    assert.equal(isExtensionSlotName(invalid), false, invalid);
  }
});

test("registerSlotContribution sorts deterministically by order/priority ASC, pluginId ASC, id ASC", () => {
  unregisterPluginSlots("p.alpha");
  unregisterPluginSlots("p.beta");

  const d1 = registerSlotContribution({ pluginId: "p.beta", slot: "header.actions", id: "b", order: 20, render: () => "b20" });
  const d2 = registerSlotContribution({ pluginId: "p.alpha", slot: "header.actions", id: "z", order: 20, render: () => "az20" });
  const d3 = registerSlotContribution({ pluginId: "p.alpha", slot: "header.actions", id: "a", order: 20, render: () => "aa20" });
  const d4 = registerSlotContribution({ pluginId: "p.beta", slot: "header.actions", id: "first", priority: 5, render: () => "b5" });
  const d5 = registerSlotContribution({ pluginId: "p.alpha", slot: "header.actions", id: "def", render: () => "def100" });

  try {
    const snap = getSlotSnapshot("header.actions");
    assert.deepEqual(
      snap.map((s) => `${s.pluginId}:${s.id}:${s.order}`),
      ["p.beta:first:5", "p.alpha:a:20", "p.alpha:z:20", "p.beta:b:20", "p.alpha:def:100"],
    );
  } finally {
    d1();
    d2();
    d3();
    d4();
    d5();
  }
});

test("getSlotSnapshot returns cached references until the slot actually changes", () => {
  unregisterPluginSlots("p.cache");
  const empty1 = getSlotSnapshot("sidebar.section");
  const empty2 = getSlotSnapshot("sidebar.section");
  assert.equal(empty1, empty2);
  assert.equal(empty1.length, 0);

  const disposeHeader = registerSlotContribution({ pluginId: "p.cache", slot: "header.actions", id: "h", render: () => null });
  const emptyAfterOther = getSlotSnapshot("sidebar.section");
  assert.equal(emptyAfterOther, empty1);

  const disposeSidebar = registerSlotContribution({ pluginId: "p.cache", slot: "sidebar.section", id: "s", render: () => "hi" });
  const filled1 = getSlotSnapshot("sidebar.section");
  const filled2 = getSlotSnapshot("sidebar.section");
  assert.equal(filled1, filled2);
  assert.equal(filled1.length, 1);

  disposeHeader();
  assert.equal(getSlotSnapshot("sidebar.section"), filled1);

  disposeSidebar();
  assert.equal(getSlotSnapshot("sidebar.section").length, 0);
});

test("re-registering the same (pluginId, slot, id) replaces old contribution without old disposer removing the new one", () => {
  unregisterPluginSlots("p.dup");
  const oldDispose = registerSlotContribution({ pluginId: "p.dup", slot: "chat.turn.footer", id: "badge", order: 10, render: () => "old" });
  const newDispose = registerSlotContribution({ pluginId: "p.dup", slot: "chat.turn.footer", id: "badge", order: 50, render: () => "new" });

  assert.equal(getSlotSnapshot("chat.turn.footer").length, 1);
  assert.equal(getSlotSnapshot("chat.turn.footer")[0]?.render({ slot: "chat.turn.footer" }), "new");

  // Old disposer must be a no-op for the replacement entry.
  oldDispose();
  assert.equal(getSlotSnapshot("chat.turn.footer").length, 1);
  assert.equal(getSlotSnapshot("chat.turn.footer")[0]?.order, 50);

  newDispose();
  assert.equal(getSlotSnapshot("chat.turn.footer").length, 0);
});

test("subscribeSlots, subscribeSlot, and unregisterPluginSlots notify cleanly and clean up all slots for a plugin", () => {
  unregisterPluginSlots("p.one");
  unregisterPluginSlots("p.two");

  let allCalls = 0;
  let sidebarCalls = 0;
  let footerCalls = 0;
  const unsubAll = subscribeSlots(() => {
    allCalls += 1;
  });
  const unsubSidebar = subscribeSlot("sidebar.section", () => {
    sidebarCalls += 1;
  });
  const unsubFooter = subscribeSlot("chat.turn.footer", () => {
    footerCalls += 1;
  });

  try {
    registerSlotContribution({ pluginId: "p.one", slot: "sidebar.section", id: "s1", render: () => "1" });
    registerSlotContribution({ pluginId: "p.one", slot: "chat.turn.footer", id: "f1", render: () => "1" });
    registerSlotContribution({ pluginId: "p.two", slot: "sidebar.section", id: "s2", render: () => "2" });
    assert.equal(allCalls, 3);
    assert.equal(sidebarCalls, 2);
    assert.equal(footerCalls, 1);

    unregisterPluginSlots("p.one");
    assert.deepEqual(
      getSlotSnapshot("sidebar.section").map((s) => s.pluginId),
      ["p.two"],
    );
    assert.equal(getSlotSnapshot("chat.turn.footer").length, 0);
    assert.equal(allCalls, 4);
    assert.equal(sidebarCalls, 3);
    assert.equal(footerCalls, 2);

    // Unregistering an idle plugin does not fire listeners.
    unregisterPluginSlots("p.one");
    assert.equal(allCalls, 4);
  } finally {
    unsubAll();
    unsubSidebar();
    unsubFooter();
    unregisterPluginSlots("p.two");
  }
});

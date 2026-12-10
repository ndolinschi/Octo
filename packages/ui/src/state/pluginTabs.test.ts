import assert from "node:assert/strict";
import test from "node:test";
import {
  getPluginPanel,
  getPluginTabsRevision,
  isPluginPanelAllowed,
  listPluginPanels,
  markPluginTabsSynced,
  registerPluginPanel,
  setPluginPanelLoading,
  subscribePluginTabs,
  unregisterPluginPanels,
} from "./pluginTabs";

test("registerPluginPanel stores, lists deterministically, and returns an idempotent disposer", () => {
  unregisterPluginPanels("p.a");
  unregisterPluginPanels("p.b");

  const empty1 = listPluginPanels();
  const empty2 = listPluginPanels();
  assert.equal(empty1, empty2);
  assert.equal(empty1.length, 0);

  let notifications = 0;
  const unsub = subscribePluginTabs(() => {
    notifications += 1;
  });

  try {
    const r0 = getPluginTabsRevision();
    const d1 = registerPluginPanel({ pluginId: "p.b", viewId: "main", title: "Beta Panel", icon: "activity", render: () => "b" });
    const d2 = registerPluginPanel({ pluginId: "p.a", viewId: "z", title: "Alpha Z", render: () => "az" });
    const d3 = registerPluginPanel({ pluginId: "p.a", viewId: "a", title: "Alpha A", render: () => "aa" });

    assert.equal(getPluginTabsRevision(), r0 + 3);
    assert.equal(notifications, 3);

    const list1 = listPluginPanels();
    const list2 = listPluginPanels();
    assert.equal(list1, list2);
    assert.deepEqual(
      list1.map((p) => `${p.pluginId}:${p.viewId}:${p.title}`),
      ["p.a:a:Alpha A", "p.a:z:Alpha Z", "p.b:main:Beta Panel"],
    );
    assert.equal(getPluginPanel("p.b", "main")?.icon, "activity");

    d2();
    d2();
    assert.equal(getPluginPanel("p.a", "z"), undefined);
    assert.equal(notifications, 4);

    // Re-registering same key protects against old disposer clobbering.
    const d1New = registerPluginPanel({ pluginId: "p.b", viewId: "main", title: "Beta Updated", render: () => "b2" });
    d1();
    assert.equal(getPluginPanel("p.b", "main")?.title, "Beta Updated");

    d1New();
    d3();
    assert.equal(listPluginPanels().length, 0);
  } finally {
    unsub();
    unregisterPluginPanels("p.a");
    unregisterPluginPanels("p.b");
  }
});

test("unregisterPluginPanels removes all panels belonging to one plugin only", () => {
  unregisterPluginPanels("p.one");
  unregisterPluginPanels("p.two");

  registerPluginPanel({ pluginId: "p.one", viewId: "v1", title: "One 1", render: () => null });
  registerPluginPanel({ pluginId: "p.one", viewId: "v2", title: "One 2", render: () => null });
  registerPluginPanel({ pluginId: "p.two", viewId: "v1", title: "Two 1", render: () => null });

  const revBefore = getPluginTabsRevision();
  unregisterPluginPanels("p.one");
  assert.equal(getPluginTabsRevision(), revBefore + 1);
  assert.deepEqual(
    listPluginPanels().map((p) => p.pluginId),
    ["p.two"],
  );

  // Removing a plugin with no panels is a no-op.
  unregisterPluginPanels("p.one");
  assert.equal(getPluginTabsRevision(), revBefore + 1);

  unregisterPluginPanels("p.two");
});

test("isPluginPanelAllowed tracks initial sync and transient plugin reload state", () => {
  markPluginTabsSynced(false);
  unregisterPluginPanels("p.sync");
  let notifications = 0;
  const unsub = subscribePluginTabs(() => {
    notifications += 1;
  });

  try {
    // Before sync, persisted plugin tabs stay allowed so startup reload doesn't prune them early.
    assert.equal(isPluginPanelAllowed("p.sync", "main"), true);

    markPluginTabsSynced(true);
    assert.equal(notifications, 1);
    assert.equal(isPluginPanelAllowed("p.sync", "main"), false);

    // Registered panels are allowed after sync.
    const disposePanel = registerPluginPanel({ pluginId: "p.sync", viewId: "main", title: "Sync Panel", render: () => null });
    assert.equal(isPluginPanelAllowed("p.sync", "main"), true);
    assert.equal(notifications, 2);

    // During hot-reload, loading=true keeps the open dock tab allowed across panel swap.
    setPluginPanelLoading("p.sync", true);
    disposePanel();
    assert.equal(getPluginPanel("p.sync", "main"), undefined);
    assert.equal(isPluginPanelAllowed("p.sync", "main"), true);
    assert.equal(notifications, 3);

    // Once reload finishes or fails without re-registering the panel, clearing loading notifies subscribers to prune.
    setPluginPanelLoading("p.sync", false);
    assert.equal(isPluginPanelAllowed("p.sync", "main"), false);
    assert.equal(notifications, 4);
  } finally {
    unsub();
    setPluginPanelLoading("p.sync", false);
    unregisterPluginPanels("p.sync");
    markPluginTabsSynced(false);
  }
});

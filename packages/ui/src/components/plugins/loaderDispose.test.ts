import assert from "node:assert/strict";
import test from "node:test";
import { getSlotSnapshot, unregisterPluginSlots } from "../../state/pluginSlots";
import { unregisterPluginPanels } from "../../state/pluginTabs";
import type { PluginContext } from "./hostSdk";
import { createPluginLoader } from "./loader";
import { sampleExtension, stubExtensionsApi } from "./testFixtures";

test("createPluginLoader invokes { dispose() } returned by activate(sdk) once on unload", async () => {
  unregisterPluginSlots("octo.disposable");
  unregisterPluginPanels("octo.disposable");

  let disposeCalls = 0;
  let deactivateCalls = 0;
  const record = sampleExtension({ id: "octo.disposable" });
  const loader = createPluginLoader({
    extensions: stubExtensionsApi(),
    hostCallbacks: {
      registerEventSubscription: () => () => undefined,
      getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
      subscribeWorkspace: () => () => undefined,
    },
    createBlobUrl: () => "blob:disposable-1",
    revokeBlobUrl: () => undefined,
    injectStyle: () => () => undefined,
    importModule: async () => ({
      activate(sdk: PluginContext) {
        sdk.slots.register("header.actions", { id: "d", render: () => "ok" });
        return {
          dispose() {
            disposeCalls += 1;
          },
        };
      },
      deactivate() {
        deactivateCalls += 1;
      },
    }),
  });

  try {
    assert.equal(await loader.loadPlugin(record), true);
    assert.equal(getSlotSnapshot("header.actions").length, 1);

    loader.unloadPlugin("octo.disposable");
    loader.unloadPlugin("octo.disposable");
    assert.equal(disposeCalls, 1);
    assert.equal(deactivateCalls, 1);
    assert.equal(getSlotSnapshot("header.actions").length, 0);
  } finally {
    loader.disposeAll();
  }
});

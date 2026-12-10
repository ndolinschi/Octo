import type { ExtensionsApi } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { getPluginFrontendError } from "../../state/pluginRuntimeBus";
import { unregisterPluginSlots } from "../../state/pluginSlots";
import { unregisterPluginPanels } from "../../state/pluginTabs";
import { clearToasts } from "../../state/toasts";
import type { PluginContext } from "./hostSdk";
import { createPluginRuntimeHost } from "./runtimeHost";
import { flushAsync, makeExtension } from "./testFixtures";

test("runtimeHost records frontend permission errors in pluginRuntimeBus and calls extensions.reportError", async () => {
  clearToasts();
  unregisterPluginSlots("octo.permfail");
  unregisterPluginPanels("octo.permfail");

  const reported: { id: string; error: string }[] = [];
  const rec = makeExtension({
    id: "octo.permfail",
    permissions: [],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id: "octo.permfail",
      name: "Perm Fail",
      version: "1.0.0",
      permissions: [],
      frontend: { entry: "frontend/index.js", slots: ["header.actions"] },
    },
  });

  const extensions: ExtensionsApi = {
    list: async () => [rec],
    get: async () => rec,
    installZip: async () => rec,
    enable: async () => rec,
    disable: async () => rec,
    uninstall: async () => ({ deleted: true, id: rec.id }),
    getConfig: async () => ({ config: {} }),
    setConfig: async () => rec,
    fetchAssetText: async () => "export function activate() {}",
    callRpc: async <T = unknown>() => ({}) as T,
    emitEvent: async () => {
      throw new Error("unused");
    },
    reportError: async (id, input) => {
      reported.push({ id, error: input.error });
      return { ...rec, status: "error", enabled: false, lastError: input.error };
    },
    subscribeEvents: () => () => undefined,
  };

  const runtime = createPluginRuntimeHost({
    extensions,
    getWorkspaceSnapshot: () => ({ projectId: "prj_1", sessionId: "ses_1", theme: "dark", health: "online" }),
    subscribeWorkspace: () => () => undefined,
    loaderOverrides: {
      createBlobUrl: () => "blob:permfail",
      revokeBlobUrl: () => undefined,
      injectStyle: () => () => undefined,
      importModule: async () => ({
        activate(sdk: PluginContext) {
          sdk.slots.register("header.actions", { id: "x", render: () => "x" });
        },
      }),
    },
  });

  try {
    await flushAsync();
    assert.equal(runtime.isLoaded("octo.permfail"), false);
    assert.match(getPluginFrontendError("octo.permfail") ?? "", /lacks permission "ui:slots"/);
    assert.equal(reported.length, 1);
    assert.equal(reported[0]?.id, "octo.permfail");

    runtime.unload("octo.permfail");
    assert.equal(getPluginFrontendError("octo.permfail"), null);
  } finally {
    runtime.dispose();
    unregisterPluginSlots("octo.permfail");
    unregisterPluginPanels("octo.permfail");
    clearToasts();
  }
});

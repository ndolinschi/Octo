import {
  createBrowserLocalItemsAdapter,
  createLocalItemsStore,
  type LocalItemsState,
  type LocalItemsStorageAdapter,
  type LocalItemsStore,
  type LocalScratchNote,
  type OfflinePromptStatus,
  type OfflineQueuedPrompt,
} from "@octo/agent-client/offline";
import { invokeNative, invokeVoid, isTauri } from "../native/ipc";

export {
  createLocalItemsStore,
  type LocalItemsState,
  type LocalItemsStorageAdapter,
  type LocalItemsStore,
  type LocalScratchNote,
  type OfflinePromptStatus,
  type OfflineQueuedPrompt,
};

const browserFallback = createBrowserLocalItemsAdapter("ios");

export const defaultLocalItemsAdapter: LocalItemsStorageAdapter = {
  async readJson() {
    if (isTauri()) return await invokeNative<string | null>("octo_storage_read_json", { name: "local-items.json" });
    return await browserFallback.readJson();
  },
  async writeJson(raw) {
    if (isTauri()) {
      await invokeVoid("octo_storage_write_json", { name: "local-items.json", content: raw });
      return;
    }
    await browserFallback.writeJson(raw);
  },
};

export const localItemsStore = createLocalItemsStore(defaultLocalItemsAdapter);

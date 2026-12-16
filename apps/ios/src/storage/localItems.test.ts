import assert from "node:assert/strict";
import test from "node:test";
import { createLocalItemsStore } from "./localItems.ts";

test("localItemsStore handles scratchpad notes CRUD and partial flush failure safely", async () => {
  let raw: string | null = null;
  const store = createLocalItemsStore({
    async readJson() {
      return raw;
    },
    async writeJson(next) {
      raw = next;
    },
  });

  const s1 = await store.upsertNote({ title: "Fix LAN timeout", body: "Check NWBrowser resolver", hostId: "h1" });
  assert.equal(s1.notes.length, 1);
  const noteId = s1.notes[0]?.id ?? "";

  await store.upsertNote({ id: noteId, title: "Updated note", body: "Resolved cleanly", hostId: "h1" });
  assert.equal((await store.load()).notes[0]?.title, "Updated note");

  await store.enqueuePrompt({ hostId: "h1", projectId: "p1", text: "Run tests" });
  await store.enqueuePrompt({ hostId: "h1", projectId: "p1", text: "Deploy fix" });
  await store.enqueuePrompt({ hostId: "h2", projectId: "p2", text: "Other host prompt" });

  const flushed = await store.flushPromptsForHost("h1", async (item) => {
    if (item.text === "Deploy fix") throw new Error("bridge offline");
  });

  assert.equal(flushed.sentCount, 1);
  assert.equal(flushed.state.queue.length, 2);
  const failed = flushed.state.queue.find((q) => q.text === "Deploy fix");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.error, "bridge offline");

  const afterDel = await store.deleteNote(noteId);
  assert.equal(afterDel.notes.length, 0);
});

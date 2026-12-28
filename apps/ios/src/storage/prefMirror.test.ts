import assert from "node:assert/strict";
import test from "node:test";
import { createPrefMirror, hydrateNativePrefs, type PrefMirrorAdapter } from "./prefMirror.ts";

test("hydrateNativePrefs filters octo.* entries and createPrefMirror batches + flushes writes", async () => {
  let raw: string | null = JSON.stringify({
    "octo.theme": "dark",
    "ignored.key": "nope",
  });
  const patches: Record<string, string | null>[] = [];
  const adapter: PrefMirrorAdapter = {
    async readPrefsJson() {
      return raw;
    },
    async patchPrefs(p) {
      patches.push(p);
      const cur = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      for (const [k, v] of Object.entries(p)) {
        if (v === null) Reflect.deleteProperty(cur, k);
        else cur[k] = v;
      }
      raw = JSON.stringify(cur);
    },
  };

  let hydrated: Readonly<Record<string, string>> = {};
  await hydrateNativePrefs(adapter, (entries) => {
    hydrated = entries;
  });
  assert.deepEqual(hydrated, { "octo.theme": "dark" });

  const listeners = new Set<(k: string, v: string) => void>();
  const mirror = createPrefMirror({
    adapter,
    debounceMs: 50,
    onWrite: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    snapshot: () => ({ "octo.theme": "dark" }),
  });

  await mirror.flush();
  for (const cb of listeners) cb("octo.motion", "reduced");
  for (const cb of listeners) cb("octo.drafts.p1", JSON.stringify({ s1: "hello" }));
  await mirror.flush();
  mirror.dispose();

  const stored = JSON.parse(raw) as Record<string, string>;
  assert.equal(stored["octo.motion"], "reduced");
  assert.equal(stored["octo.drafts.p1"], JSON.stringify({ s1: "hello" }));
  assert.equal(patches.length >= 2, true);
});

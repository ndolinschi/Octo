import { invokeNative, invokeVoid, isTauri } from "../native/ipc";

export type PrefMirrorAdapter = {
  readPrefsJson(): Promise<string | null>;
  patchPrefs(patch: Record<string, string | null>): Promise<void>;
};

const BROWSER_PREF_MIRROR_KEY = "octo.ios.prefMirror.v1";

export const defaultPrefMirrorAdapter: PrefMirrorAdapter = {
  async readPrefsJson() {
    if (isTauri()) return await invokeNative<string | null>("octo_storage_read_json", { name: "prefs.json" });
    try {
      return window.localStorage.getItem(BROWSER_PREF_MIRROR_KEY);
    } catch {
      return null;
    }
  },
  async patchPrefs(patch) {
    if (isTauri()) {
      await invokeVoid("octo_prefs_patch", { patch });
      return;
    }
    try {
      const raw = window.localStorage.getItem(BROWSER_PREF_MIRROR_KEY);
      const map: Record<string, string> = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) Reflect.deleteProperty(map, k);
        else map[k] = v;
      }
      window.localStorage.setItem(BROWSER_PREF_MIRROR_KEY, JSON.stringify(map));
    } catch {
      // Storage unavailable.
    }
  },
};

export function parsePrefsJson(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k.startsWith("octo.") && typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export async function hydrateNativePrefs(
  adapter: PrefMirrorAdapter,
  hydrateFn: (entries: Readonly<Record<string, string>>, opts?: { overwrite?: boolean }) => void,
): Promise<Record<string, string>> {
  const entries = parsePrefsJson(await adapter.readPrefsJson());
  hydrateFn(entries, { overwrite: false });
  return entries;
}

export function createPrefMirror(opts: {
  adapter?: PrefMirrorAdapter;
  onWrite: (listener: (fullKey: string, value: string) => void) => () => void;
  snapshot: () => Record<string, string>;
  debounceMs?: number;
}) {
  const adapter = opts.adapter ?? defaultPrefMirrorAdapter;
  const debounceMs = opts.debounceMs ?? 300;
  let pending: Record<string, string | null> = {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inflight: Promise<void> = Promise.resolve();

  const flush = async (): Promise<void> => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const patch = pending;
    pending = {};
    if (Object.keys(patch).length === 0) {
      await inflight;
      return;
    }
    inflight = inflight.then(() => adapter.patchPrefs(patch)).catch(() => {});
    await inflight;
  };

  const schedule = () => {
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
  };

  const unsub = opts.onWrite((fullKey, value) => {
    if (!fullKey.startsWith("octo.")) return;
    pending[fullKey] = value;
    schedule();
  });

  const snapshotEntries = opts.snapshot();
  if (Object.keys(snapshotEntries).length > 0) {
    pending = { ...snapshotEntries, ...pending };
    void flush();
  }

  return {
    flush,
    dispose() {
      unsub();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

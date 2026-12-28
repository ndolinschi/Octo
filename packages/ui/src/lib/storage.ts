import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { useLatest } from "./hooks";

/**
 * Preference storage: `localStorage` under the `octo.` prefix, guarded (it can be missing, blocked or full), with every
 * key declared once in `PREFS` and every stored value validated by a codec on read. Formats are the ones written since
 * v6; changing one needs a codec that still reads the old text.
 */

const PREFIX = "octo.";

/** A key from `PREFS`. Only this module can make one, so a key that is not in the registry does not type-check. */
export type PrefKey = string & { readonly __brand: "PrefKey" };
// The brand is applied to strings built right here, from the registry's own names.
const key = (name: string) => name as PrefKey;

/** Every `octo.*` key. A new preference is declared here and nowhere else. */
export const PREFS = {
  /** `"system" | "dark" | "light"` as plain text. */
  theme: key("theme"),
  /** `{ since, projects }`: the last `updated_at` seen per project. */
  seen: key("seen"),
  /** The dock layout of one project (`layout.ts` format). */
  layout: (projectId: string) => key(`layout.${projectId}`),
  /** `{ open, width }`: the file view's tree column. */
  fileTree: (projectId: string) => key(`fileTree.${projectId}`),
  /** Pending code comments of one project (JSON list). */
  comments: (projectId: string) => key(`comments.${projectId}`),
  /** Model names typed in the picker's "Other model…", per agent id: `{ [agentId]: string[] }` (the fallback for a harness that cannot store them). */
  customModels: key("customModels"),
  /** Preferred model and role models per agent id, kept when the bridge cannot store them: `{ [agentId]: { preferred_model?, roles? } }`. */
  agentPrefs: key("agentPrefs"),
  /** Folders chosen in the folder picker (decision 49), newest first: a JSON list of paths. */
  chosenFolders: key("chosenFolders"),
  /** The conversation's width in px beside a side group, as plain text: where the first split opens (decision 60). */
  chatSplit: key("chatSplit"),
  /** Start-screen backdrop (decision 31): `"vivid" | "mono" | "off"` as plain text. */
  backdrop: key("backdrop"),
  /** Models and agent models left out of every picker (decision 59, Settings → Models): a JSON list of setting strings. */
  hiddenModels: key("hiddenModels"),
  /** What opening the app shows (Settings → General): `"last" | "home"` as plain text. */
  startup: key("startup"),
  /** Motion (Settings → Appearance): `"system" | "reduced"` as plain text. */
  motion: key("motion"),
  /** What the sidebar lists (Settings → General, decision 96): `"tree" | "projects" | "sessions"` as plain text. */
  sidebarView: key("sidebarView"),
  /** The sidebar tree's project rows the person opened or closed: `{ [projectId]: boolean }`. */
  sidebarOpen: key("sidebarOpen"),
  /** The sidebar's width in px (200–480), as plain text: set by dragging its edge. */
  sidebarWidth: key("sidebarWidth"),
  /** The main session a project's conversation tab showed last (decision 96: `#/p/<pid>` opens it), as plain text. */
  lastSession: (projectId: string) => key(`lastSession.${projectId}`),
  /** Per-tab URL, title, viewport and batch-edits toggle of Browser tabs in one project. */
  browserTabs: (projectId: string) => key(`browserTabs.${projectId}`),
  /** Where the reader scrolled each conversation of one project to, restored on reload: `{ [memoryKey]: { top, atBottom } }` (`scrollSpots.ts`). */
  scrollSpots: (projectId: string) => key(`scroll.${projectId}`),
  /** File tree compact folders (Settings → Editor, decision 98): `"on" | "off"` as plain text. */
  compactFolders: key("compactFolders"),
  /** File tree icon theme (Settings → Editor): `"vscode" | "minimal"` as plain text. */
  fileIcons: key("fileIcons"),
  /** Transcript detail level (`Ctrl+O` / Project actions): `"normal" | "thinking" | "verbose"`. */
  transcriptView: key("transcriptView"),
  /** Desktop notifications when a session finishes, fails, or needs input while unfocused (B8): `"on" | "off"`. */
  notifications: key("notifications"),
  /** File editor auto-save toggle (FileView ⋯ menu): `"on" | "off"`. */
  editorAutoSave: key("editorAutoSave"),
  /** Where new tabs open (Settings → General): `"same" | "side"` as plain text. */
  newTabTarget: key("newTabTarget"),
  /** Review file list sidebar width in px (180–560), set by dragging its edge. */
  reviewFilesWidth: key("reviewFilesWidth"),
  /** Review pending panel sidebar width in px (280–720), set by dragging its edge. */
  reviewPendingWidth: key("reviewPendingWidth"),
  /** Review diff layout preference: `"auto" | "split" | "unified"` as plain text. */
  reviewDiffLayout: key("reviewDiffLayout"),
  /** Changes file list sidebar width in px (180–560), set by dragging its edge. */
  changesFilesWidth: key("changesFilesWidth"),
  /** Pinned/starred project ids shown at the top of the project selector and sidebar: JSON string[]. */
  pinnedProjects: key("pinnedProjects"),
  /** Optional per-session colour tints on tabs (Settings → Appearance): `"on" | "off"` as plain text. */
  tabSessionTint: key("tabSessionTint"),
  /** Session owning each open instance tab in one project (`file:*`, `terminal:*`, `browser:*`, `run:*`): JSON Record<TabId, sessionId>. */
  tabSessions: (projectId: string) => key(`tabSessions.${projectId}`),
  /** Unsent composer drafts per project (`JSON Record<string, string>`), persisted so app switches on iPad never lose typed prompts. */
  drafts: (projectId: string) => key(`drafts.${projectId}`),
  /** Collapsed computer sections in the sidebar when connected to multiple computers: `{ [computerId]: boolean }`. */
  sidebarComputersClosed: key("sidebarComputersClosed"),
} as const;

/** How a value is stored. `parse` never throws: missing, malformed or foreign text becomes a valid (default) value. */
export type Codec<T> = { parse(raw: string | null): T; stringify(value: T): string };

/** A JSON codec: `validate` turns whatever was parsed (or `undefined` when nothing usable was stored) into a valid `T`. */
export function jsonCodec<T>(validate: (parsed: unknown) => T): Codec<T> {
  return {
    parse(raw) {
      if (raw === null) return validate(undefined);
      try {
        return validate(JSON.parse(raw));
      } catch {
        // Malformed text is the same as nothing stored: the codec's default, never a crash at start-up.
        return validate(undefined);
      }
    },
    stringify: (value) => JSON.stringify(value),
  };
}

/** A plain-text codec for a fixed set of strings; anything else gives `fallback`. */
export function choiceCodec<const T extends string>(choices: readonly T[], fallback: T): Codec<T> {
  return {
    parse: (raw) => choices.find((c) => c === raw) ?? fallback,
    stringify: (value) => value,
  };
}

/** A finite number in [min, max] as plain text; anything else gives `fallback`. */
export function numberCodec(min: number, max: number, fallback: number): Codec<number> {
  return {
    parse: (raw) => {
      const n = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
    },
    stringify: (value) => String(Math.round(value)),
  };
}

const prefWriteListeners = new Set<(fullKey: string, value: string) => void>();

/** Subscribes to every `writePref` call so native hosts (iOS) can mirror `octo.*` state to disk. */
export function onPrefWrite(listener: (fullKey: string, value: string) => void): () => void {
  prefWriteListeners.add(listener);
  return () => {
    prefWriteListeners.delete(listener);
  };
}

/** Seeds `octo.*` entries into `localStorage` from durable host storage before React mounts. */
export function hydratePrefs(entries: Readonly<Record<string, string>>, opts?: { overwrite?: boolean }): void {
  const overwrite = opts?.overwrite ?? false;
  try {
    const ls = window.localStorage;
    for (const [k, v] of Object.entries(entries)) {
      if (!k.startsWith(PREFIX) || typeof v !== "string") continue;
      if (!overwrite && ls.getItem(k) !== null) continue;
      ls.setItem(k, v);
    }
  } catch {
    // Storage unavailable or full.
  }
}

/** Reads every `octo.*` entry currently in `localStorage` for native snapshot export. */
export function snapshotPrefs(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const ls = window.localStorage;
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (!k?.startsWith(PREFIX)) continue;
      const v = ls.getItem(k);
      if (v !== null) out[k] = v;
    }
  } catch {
    // Storage unavailable.
  }
  return out;
}

export function readPref(k: PrefKey): string | null {
  try {
    return window.localStorage.getItem(`${PREFIX}${k}`);
  } catch {
    return null;
  }
}

/** Writes `value`; `false` when storage is missing, blocked or full (the preference then stays in memory only). */
export function writePref(k: PrefKey, value: string): boolean {
  const fullKey = `${PREFIX}${k}`;
  let stored = true;
  try {
    window.localStorage.setItem(fullKey, value);
  } catch {
    stored = false;
  }
  // After the write: a listener that reads the key back sees the new value.
  for (const listener of prefWriteListeners) listener(fullKey, value);
  return stored;
}

/** The stored value for `k`, validated. */
export function loadPref<T>(k: PrefKey, codec: Codec<T>): T {
  return codec.parse(readPref(k));
}

/** The stored value for `k`, live: a later `writePref` shows without a remount. For codecs whose values are primitives. */
export function usePref<T extends string | number | boolean>(k: PrefKey, codec: Codec<T>): T {
  return useSyncExternalStore(onPrefWrite, () => loadPref(k, codec));
}

/**
 * State that mirrors a preference: read (and validated) once on mount, written whenever it changes, `debounceMs` after
 * the last change (0: right after the commit). `persistInitial: false` leaves storage alone until the first `set` call.
 */
export function usePersistentState<T>(
  k: PrefKey,
  codec: Codec<T>,
  options: { debounceMs?: number; persistInitial?: boolean } = {},
): [T, Dispatch<SetStateAction<T>>] {
  const { debounceMs = 0, persistInitial = true } = options;
  const [value, setValue] = useState(() => loadPref(k, codec));
  const touched = useRef(persistInitial);
  const codecRef = useLatest(codec);
  const set = useCallback((next: SetStateAction<T>) => {
    touched.current = true;
    setValue(next);
  }, []);
  useEffect(() => {
    if (!touched.current) return undefined;
    const save = () => writePref(k, codecRef.current.stringify(value));
    if (debounceMs <= 0) {
      save();
      return undefined;
    }
    const id = window.setTimeout(save, debounceMs);
    return () => window.clearTimeout(id);
  }, [k, value, debounceMs, codecRef]);
  return [value, set];
}

/** Decision 96: what the sidebar lists (Settings → General → "Sidebar shows") — projects with their sessions (default), projects only, or sessions only. */
export const sidebarViewCodec = choiceCodec(["tree", "projects", "sessions"] as const, "sessions");

/** Where new tabs open (Settings → General → "Open new tabs in") — same panel (default) or right side panel. */
export const newTabTargetCodec = choiceCodec(["same", "side"] as const, "same");

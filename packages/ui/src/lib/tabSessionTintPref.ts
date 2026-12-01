import { useSyncExternalStore } from "react";
import { choiceCodec, loadPref, PREFS, writePref } from "./storage";

/**
 * Settings → Appearance → "Session tab tints" (off by default). One value for the window: the tab strips,
 * all-tabs picker and settings row read it through this store, so a change shows at once; other windows pick
 * it up from `storage` events.
 */
const codec = choiceCodec(["on", "off"] as const, "off");
const listeners = new Set<() => void>();
let value: boolean | null = null;

const read = (): boolean => (value ??= loadPref(PREFS.tabSessionTint, codec) === "on");

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  const onStorage = () => {
    value = null;
    fn();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("storage", onStorage);
  };
}

/** Saves and applies the choice; `false`, changing nothing, when the browser's storage refused it. */
export function setTabSessionTint(on: boolean): boolean {
  if (!writePref(PREFS.tabSessionTint, codec.stringify(on ? "on" : "off"))) return false;
  value = on;
  for (const fn of listeners) fn();
  return true;
}

export function useTabSessionTint(): boolean {
  return useSyncExternalStore(subscribe, read);
}

import { invokeNative, invokeVoid, isTauri, listenNative } from "./ipc";

export function subscribeAppLifecycle(handlers: { onResume(): void; onSuspend(): void }): () => void {
  let unlistenNative: (() => void) | null = null;
  let active = true;

  void listenNative("octo-app-lifecycle", (state) => {
    if (!active) return;
    if (state === "resumed") {
      if (isTauri()) void invokeVoid("octo_end_background_grace").catch(() => {});
      handlers.onResume();
    } else if (state === "suspended") {
      handlers.onSuspend();
      if (isTauri()) void invokeNative<boolean>("octo_begin_background_grace").catch(() => {});
    }
  }).then((u) => {
    if (active) unlistenNative = u;
    else u();
  });

  const onVis = () => {
    if (document.visibilityState === "visible") {
      if (isTauri()) void invokeVoid("octo_end_background_grace").catch(() => {});
      handlers.onResume();
    } else {
      handlers.onSuspend();
    }
  };

  const onOnline = () => handlers.onResume();

  document.addEventListener("visibilitychange", onVis);
  window.addEventListener("online", onOnline);

  return () => {
    active = false;
    unlistenNative?.();
    document.removeEventListener("visibilitychange", onVis);
    window.removeEventListener("online", onOnline);
  };
}

export async function takePendingDeepLink(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    return await invokeNative<string | null>("octo_take_pending_deep_link");
  } catch {
    return null;
  }
}

export function subscribeDeepLinks(onUrl: (url: string) => void): () => void {
  let active = true;
  let unlisten: (() => void) | null = null;
  void listenNative("octo-deep-link", (payload) => {
    if (active && typeof payload === "string" && payload.trim()) {
      onUrl(payload);
    }
  }).then((u) => {
    if (active) unlisten = u;
    else u();
  });
  return () => {
    active = false;
    unlisten?.();
  };
}

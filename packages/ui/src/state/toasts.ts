export type ToastTone = "info" | "ok" | "warn" | "err";
export type ToastToneInput = ToastTone | "success" | "error" | "warning";

export type ToastInput = {
  title?: string | undefined;
  message: string;
  tone?: ToastToneInput | undefined;
  durationMs?: number | undefined;
};

export type ToastItem = {
  readonly id: string;
  readonly title?: string | undefined;
  readonly message: string;
  readonly tone: ToastTone;
  readonly createdAt: number;
};

const DEFAULT_DURATION_MS = 4500;
const MAX_TOASTS = 5;
const EMPTY_TOASTS: readonly ToastItem[] = Object.freeze([]);

let seq = 0;
let items: readonly ToastItem[] = EMPTY_TOASTS;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

export function normalizeToastTone(tone: ToastToneInput | undefined): ToastTone {
  switch (tone) {
    case "ok":
    case "success":
      return "ok";
    case "warn":
    case "warning":
      return "warn";
    case "err":
    case "error":
      return "err";
    default:
      return "info";
  }
}

function emit(): void {
  for (const cb of [...listeners]) cb();
}

function clearTimer(id: string): void {
  const timer = timers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

/** Pushes a toast onto the queue, returning its id. `durationMs: 0` or `Infinity` disables auto-dismiss. */
export function pushToast(input: ToastInput): string {
  const id = `toast-${++seq}`;
  const title = input.title?.trim();
  const toast: ToastItem = {
    id,
    ...(title ? { title } : {}),
    message: input.message,
    tone: normalizeToastTone(input.tone),
    createdAt: Date.now(),
  };
  const next = [...items, toast];
  while (next.length > MAX_TOASTS) {
    const evicted = next.shift();
    if (evicted) clearTimer(evicted.id);
  }
  items = Object.freeze(next);

  const duration = input.durationMs ?? DEFAULT_DURATION_MS;
  if (Number.isFinite(duration) && duration > 0) {
    const timer = setTimeout(() => {
      dismissToast(id);
    }, duration);
    const maybeTimer: unknown = timer;
    if (typeof maybeTimer === "object" && maybeTimer !== null && "unref" in maybeTimer && typeof maybeTimer.unref === "function") {
      (maybeTimer as { unref(): void }).unref();
    }
    timers.set(id, timer);
  }
  emit();
  return id;
}

/** Dismisses a toast by id and clears any pending auto-dismiss timer. */
export function dismissToast(id: string): void {
  clearTimer(id);
  const next = items.filter((t) => t.id !== id);
  if (next.length === items.length) return;
  items = next.length === 0 ? EMPTY_TOASTS : Object.freeze(next);
  emit();
}

/** Clears every queued toast and cancels all timers. */
export function clearToasts(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  if (items.length === 0) return;
  items = EMPTY_TOASTS;
  emit();
}

/** Returns the cached toast list snapshot (`useSyncExternalStore`-safe). */
export function getToastsSnapshot(): readonly ToastItem[] {
  return items;
}

/** Subscribes to toast queue changes (`useSyncExternalStore`-compatible). */
export function subscribeToasts(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

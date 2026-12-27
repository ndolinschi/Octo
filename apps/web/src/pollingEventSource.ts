import type { EventSourceCtor, EventSourceLike } from "@octo/agent-client";
import type { FetchFn } from "./pairing";

/**
 * The project event stream over long polls (spec 2026-11-14-remote-access-mobile-design.md, section 4): Cloudflare's quick
 * tunnels do not carry Server-Sent Events, so the harness's tunnel listener offers `GET …/events/poll`. This class is the
 * `EventSourceLike` the agent-client already accepts as an option, so the client and the UI are unchanged.
 *
 * - The URL the client builds (`…/v1/projects/{pid}/events?token=…`) is read for its project; the token in it is
 *   dropped (the tunnel refuses tokens in addresses) and sent as a header instead.
 * - Opening a stream fires `open` (the client re-reads what it may have missed); every answered poll fires `heartbeat`
 *   (the client's stale-stream watchdog); each event is dispatched under its `type` with its JSON as `data`.
 * - A terminal's and a language server's streams have no long poll. Only the local network listener serves them (their
 *   routes are workspace-class), which carries Server-Sent Events, so they are read with `fetch` (`EventSource` cannot
 *   send the header). That listener is HTTP/1.1, where a browser allows six connections to a host and each stream holds one, so
 *   at most {@link MAX_HELD_STREAMS} are open at a time: the next one is refused (the constructor throws, saying why).
 * - `410 stream_gone`: a new stream (and `open` again). `401`: closed for good (`readyState` 2); the page's fetch guard
 *   has already sent the phone back to pairing. A network failure: retry after 1, 2, 4 … 15 s.
 */
export type PollingOptions = {
  token: string;
  fetch: FetchFn;
  /** Seconds a poll may wait for an event (the harness caps it at 25; Cloudflare ends silent requests near 100 s). */
  wait?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * P2-4: how long one poll may take before it is abandoned (a tunnel that stalls must not hold the stream for good); then it
   * counts as a network failure and the stream reopens. Default: `wait` + 20 s.
   */
  deadlineMs?: number;
  /** Optional wake-up hook for tests; defaults to browser `document` (`visibilitychange`) and `window` (`online`). */
  wakeTarget?: {
    onResume(cb: () => void): () => void;
  };
};

/** Leaves two of the browser's six connections: one for the long poll, one for every other request. */
export const MAX_HELD_STREAMS = 4;

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

function subscribeWake(onWake: () => void, custom?: PollingOptions["wakeTarget"]): () => void {
  if (custom) return custom.onResume(onWake);
  const cleanups: (() => void)[] = [];
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const onVisibility = () => {
      if (document.visibilityState === "visible") onWake();
    };
    document.addEventListener("visibilitychange", onVisibility);
    cleanups.push(() => document.removeEventListener("visibilitychange", onVisibility));
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", onWake);
    cleanups.push(() => window.removeEventListener("online", onWake));
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

/** `/v1/projects/{pid}/events` of an EventSource URL, as the poll URL; null for any other stream. */
export function pollUrlOf(url: string): string | null {
  const m = /^(.*\/v1\/projects\/[^/?#]+\/events)(?:\?.*)?$/.exec(url);
  return m?.[1] ? `${m[1]}/poll` : null;
}

/** A terminal's or language server's `…/{id}/events` of an EventSource URL, without its token; null for any other stream. */
export function sseUrlOf(url: string): string | null {
  return /^(.*\/v1\/projects\/[^/?#]+\/(?:terminals|lsp\/sessions)\/[^/?#]+\/events)(?:\?.*)?$/.exec(url)?.[1] ?? null;
}

type Listener = (ev: { data?: unknown }) => void;

export function pollingEventSource(opts: PollingOptions): EventSourceCtor {
  const sleep = opts.sleep ?? defaultSleep;
  const wait = opts.wait ?? 20;
  const deadlineMs = opts.deadlineMs ?? (wait + 20) * 1000;
  let held = 0;
  return class PollingEventSource implements EventSourceLike {
    readyState = 0;
    onopen: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    private readonly listeners = new Map<string, Listener[]>();
    private readonly abort = new AbortController();
    private stepAbort: AbortController | null = null;
    private unlistenWake: (() => void) | null = null;
    private woke = false;
    private closed = false;
    private holds = false;

    constructor(url: string) {
      const sse = sseUrlOf(url);
      if (sse) {
        if (held >= MAX_HELD_STREAMS) {
          throw new Error(
            `Only ${String(MAX_HELD_STREAMS)} terminals and language servers can be open here at once. Close a terminal tab, then restart this one.`,
          );
        }
        held++;
        this.holds = true;
        void this.stream(sse);
        return;
      }
      const poll = pollUrlOf(url);
      if (!poll) {
        this.readyState = 2;
        queueMicrotask(() => this.onerror?.({ type: "error" }));
        return;
      }
      this.unlistenWake = subscribeWake(() => this.wake(), opts.wakeTarget);
      void this.run(poll);
    }

    addEventListener(type: string, listener: Listener): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    close(): void {
      if (this.holds) held--;
      this.holds = false;
      this.closed = true;
      this.readyState = 2;
      this.cleanupWake();
      this.abort.abort();
      this.stepAbort?.abort();
    }

    private cleanupWake(): void {
      this.unlistenWake?.();
      this.unlistenWake = null;
    }

    /** Wakes mobile clients immediately on `visibilitychange` (visible) or `online`: cancels backoff or a stale poll. */
    private wake(): void {
      if (this.closed) return;
      this.woke = true;
      this.stepAbort?.abort();
    }

    /** Read through a method: `close()` may run while a poll is awaited, which narrowing cannot see. */
    private isClosed(): boolean {
      return this.closed;
    }

    private emit(type: string, data: string): void {
      for (const l of this.listeners.get(type) ?? []) l({ data });
    }

    private async get(url: string): Promise<{ status: number; body: unknown; poll?: ParsedPoll | null }> {
      // This poll's own signal: aborted by `close()`, by `wake()`, or by its deadline.
      const one = new AbortController();
      this.stepAbort = one;
      const stop = () => one.abort();
      this.abort.signal.addEventListener("abort", stop);
      const timer = setTimeout(stop, deadlineMs);
      one.signal.addEventListener("abort", () => clearTimeout(timer));
      try {
        const res = await opts.fetch(url, { headers: { Authorization: `Bearer ${opts.token}` }, signal: one.signal });
        let body: unknown = null;
        let poll: ParsedPoll | null = null;
        const withText = res as { text?: () => Promise<string> };
        try {
          if (typeof withText.text === "function") {
            const raw = await withText.text();
            if (res.status === 200) poll = parsePollText(raw);
            if (!poll && raw) body = JSON.parse(raw);
          } else {
            body = await res.json();
          }
        } catch (err) {
          if (one.signal.aborted) throw err;
          body = null; // an unreadable answer counts as an empty poll; the next one tries again
        }
        return { status: res.status, body, poll };
      } finally {
        clearTimeout(timer);
        this.abort.signal.removeEventListener("abort", stop);
        if (this.stepAbort === one) this.stepAbort = null;
      }
    }

    private async backoffSleep(ms: number): Promise<void> {
      const backoff = new AbortController();
      this.stepAbort = backoff;
      const stop = () => backoff.abort();
      this.abort.signal.addEventListener("abort", stop);
      try {
        await sleep(ms, backoff.signal);
      } finally {
        this.abort.signal.removeEventListener("abort", stop);
        if (this.stepAbort === backoff) this.stepAbort = null;
      }
    }

    /** Server-Sent Events over `fetch`, reconnecting like `EventSource` does; a refusal (4xx but 409) closes for good. */
    private async stream(url: string): Promise<void> {
      let failures = 0;
      while (!this.isClosed()) {
        try {
          const res = (await opts.fetch(url, {
            headers: { Authorization: `Bearer ${opts.token}` },
            signal: this.abort.signal,
          })) as unknown as { status: number; body: ReadableStream<Uint8Array> | null };
          // 409: the harness has not yet noticed that the previous connection of this stream is gone.
          if (res.status >= 400 && res.status < 500 && res.status !== 409) {
            this.readyState = 2;
            this.onerror?.({ type: "error", status: res.status });
            return;
          }
          if (res.status !== 200 || !res.body) throw new Error(`stream answered ${String(res.status)}`);
          this.readyState = 1;
          failures = 0;
          const reader = res.body.getReader();
          const text = new TextDecoder();
          let rest = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const frames = (rest + text.decode(value, { stream: true })).split("\n\n");
            rest = frames.pop() ?? "";
            for (const frame of frames) {
              const m = /^event: (.*)\ndata: (.*)$/.exec(frame); // the harness's frames; `: ping` comments do not match
              if (m?.[1] && !this.isClosed()) this.emit(m[1], m[2] ?? "");
            }
          }
        } catch {
          // a network failure: reconnect below
        }
        if (this.isClosed()) return;
        this.readyState = 0;
        this.onerror?.({ type: "error" });
        if (this.isClosed()) return;
        await this.backoffSleep(Math.min(15_000, 1000 * 2 ** Math.min(failures++, 4)));
      }
    }

    private async run(pollUrl: string): Promise<void> {
      let stream: string | null = null;
      let failures = 0;
      try {
        while (!this.closed) {
          try {
            this.woke = false;
            const url: string = stream ? `${pollUrl}?stream=${encodeURIComponent(stream)}&wait=${String(wait)}` : pollUrl;
            const { status, body, poll } = await this.get(url);
            if (this.isClosed()) return;
            if (status === 401 || status === 403) {
              this.readyState = 2;
              this.onerror?.({ type: "error", status });
              return;
            }
            if (status === 410) {
              stream = null;
              this.readyState = 0;
              continue;
            }
            if (status !== 200 || (!poll && !isPoll(body))) throw new Error(`poll answered ${String(status)}`);
            failures = 0;
            const nextStream = poll ? poll.stream : (body as { stream: string }).stream;
            if (!stream) {
              stream = nextStream;
              this.readyState = 1;
              this.onopen?.({ type: "open" });
            }
            if (poll) {
              for (const ev of poll.events) {
                if (this.isClosed()) return;
                this.emit(ev.type, ev.raw);
              }
            } else {
              for (const ev of (body as { events: unknown[] }).events) {
                if (this.isClosed()) return;
                if (isRecord(ev) && typeof ev.type === "string") this.emit(ev.type, JSON.stringify(ev));
              }
            }
            this.emit("heartbeat", "{}");
          } catch {
            if (this.isClosed()) return;
            if (this.woke) {
              this.woke = false;
              failures = 0;
              stream = null;
              this.readyState = 0;
              continue;
            }
            failures++;
            stream = null;
            this.readyState = 0;
            this.onerror?.({ type: "error" });
            await this.backoffSleep(Math.min(15_000, 1000 * 2 ** Math.min(failures - 1, 4)));
            if (this.woke) {
              this.woke = false;
              failures = 0;
            }
          }
        }
      } finally {
        this.cleanupWake();
      }
    }
  };
}

type ParsedPoll = { stream: string; events: { type: string; raw: string }[] };

function skipWs(s: string, i: number): number {
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
    else break;
  }
  return i;
}

function scanString(s: string, start: number): { value: string; end: number } | null {
  if (s.charCodeAt(start) !== 0x22) return null;
  let i = start + 1;
  let escaped = false;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x22) {
      const end = i + 1;
      const value = escaped ? (JSON.parse(s.slice(start, end)) as string) : s.slice(start + 1, i);
      return { value, end };
    }
    if (c === 0x5c) {
      escaped = true;
      i += 2;
      continue;
    }
    i++;
  }
  return null;
}

function skipValue(s: string, start: number): number {
  let i = skipWs(s, start);
  const first = s.charCodeAt(i);
  if (first === 0x22) {
    return scanString(s, i)?.end ?? -1;
  }
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c === 0x22) {
        const end = scanString(s, i)?.end ?? -1;
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (c === 0x7b || c === 0x5b) depth++;
      else if (c === 0x7d || c === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 0x2c || c === 0x5d || c === 0x7d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break;
    i++;
  }
  return i > start ? i : -1;
}

function scanEventObject(s: string, start: number): { type: string | null; end: number } | null {
  let i = skipWs(s, start + 1);
  let type: string | null = null;
  if (s.charCodeAt(i) === 0x7d) return { type: null, end: i + 1 };
  while (i < s.length) {
    const key = scanString(s, i);
    if (!key) return null;
    i = skipWs(s, key.end);
    if (s.charCodeAt(i) !== 0x3a) return null;
    i = skipWs(s, i + 1);
    if (key.value === "type") {
      if (s.charCodeAt(i) === 0x22) {
        const val = scanString(s, i);
        if (!val) return null;
        type = val.value;
        i = val.end;
      } else {
        i = skipValue(s, i);
        if (i < 0) return null;
      }
    } else {
      i = skipValue(s, i);
      if (i < 0) return null;
    }
    i = skipWs(s, i);
    const sep = s.charCodeAt(i);
    if (sep === 0x2c) {
      i = skipWs(s, i + 1);
      continue;
    }
    if (sep === 0x7d) return { type, end: i + 1 };
    return null;
  }
  return null;
}

/** Extracts `stream` and raw JSON slices for each event object without parsing+re-stringifying event payloads. */
export function parsePollText(raw: string): ParsedPoll | null {
  let i = skipWs(raw, 0);
  if (raw.charCodeAt(i) !== 0x7b) return null;
  i = skipWs(raw, i + 1);
  if (raw.charCodeAt(i) === 0x7d) return null;
  let stream: string | null = null;
  let events: { type: string; raw: string }[] | null = null;
  while (i < raw.length) {
    const key = scanString(raw, i);
    if (!key) return null;
    i = skipWs(raw, key.end);
    if (raw.charCodeAt(i) !== 0x3a) return null;
    i = skipWs(raw, i + 1);
    if (key.value === "stream") {
      const val = scanString(raw, i);
      if (!val) return null;
      stream = val.value;
      i = val.end;
    } else if (key.value === "events") {
      if (raw.charCodeAt(i) !== 0x5b) return null;
      events = [];
      i = skipWs(raw, i + 1);
      if (raw.charCodeAt(i) === 0x5d) {
        i++;
      } else {
        while (i < raw.length) {
          if (raw.charCodeAt(i) === 0x7b) {
            const objStart = i;
            const ev = scanEventObject(raw, objStart);
            if (!ev) return null;
            if (ev.type !== null) events.push({ type: ev.type, raw: raw.slice(objStart, ev.end) });
            i = ev.end;
          } else {
            i = skipValue(raw, i);
            if (i < 0) return null;
          }
          i = skipWs(raw, i);
          const sep = raw.charCodeAt(i);
          if (sep === 0x2c) {
            i = skipWs(raw, i + 1);
            continue;
          }
          if (sep === 0x5d) {
            i++;
            break;
          }
          return null;
        }
      }
    } else {
      i = skipValue(raw, i);
      if (i < 0) return null;
    }
    i = skipWs(raw, i);
    const sep = raw.charCodeAt(i);
    if (sep === 0x2c) {
      i = skipWs(raw, i + 1);
      continue;
    }
    if (sep === 0x7d) {
      i = skipWs(raw, i + 1);
      return i === raw.length && stream !== null && events !== null ? { stream, events } : null;
    }
    return null;
  }
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isPoll(v: unknown): v is { stream: string; events: unknown[] } {
  return isRecord(v) && typeof v.stream === "string" && Array.isArray(v.events);
}

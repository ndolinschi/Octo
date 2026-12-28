import { invokeNative, isTauri, listenNative } from "../native/ipc";

type SseOpenPayload = { id: string };
type SseFramePayload = { id: string; event: string | null; data: string; lastEventId: string | null };
type SseErrorPayload = { id: string; message: string; status: number | null };
type SseClosePayload = { id: string; reason: string };

export interface MinimalEventSource {
  readonly CONNECTING: number;
  readonly OPEN: number;
  readonly CLOSED: number;
  readonly readyState: number;
  readonly url: string;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent<string>) => void) | null;
  onerror: ((ev: Event) => void) | null;
  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void;
  removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void;
  close(): void;
}

export type SseEventSourceOptions = {
  token?: string;
  tauri?: boolean;
  invoke?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  listen?: (event: string, handler: (payload: unknown) => void) => Promise<() => void>;
  fetchFn?: typeof fetch;
  onAuthError?: (code: string) => void;
};

function asRecord(p: unknown): Record<string, unknown> | null {
  return typeof p === "object" && p !== null ? (p as Record<string, unknown>) : null;
}

function asSseOpen(p: unknown): SseOpenPayload | null {
  const r = asRecord(p);
  return r && typeof r.id === "string" ? { id: r.id } : null;
}

function asSseFrame(p: unknown): SseFramePayload | null {
  const r = asRecord(p);
  if (!r || typeof r.id !== "string" || typeof r.data !== "string") return null;
  return {
    id: r.id,
    event: typeof r.event === "string" ? r.event : null,
    data: r.data,
    lastEventId: typeof r.lastEventId === "string" ? r.lastEventId : null,
  };
}

function asSseError(p: unknown): SseErrorPayload | null {
  const r = asRecord(p);
  if (!r || typeof r.id !== "string" || typeof r.message !== "string") return null;
  return { id: r.id, message: r.message, status: typeof r.status === "number" ? r.status : null };
}

function asSseClose(p: unknown): SseClosePayload | null {
  const r = asRecord(p);
  if (!r || typeof r.id !== "string" || typeof r.reason !== "string") return null;
  return { id: r.id, reason: r.reason };
}

/** Removes any `?token=` / `&token=` query parameter so harness never sees a query token. */
export function stripTokenQuery(rawUrl: string): string {
  try {
    const u = new URL(rawUrl, "http://localhost");
    u.searchParams.delete("token");
    return rawUrl.startsWith("/") ? `${u.pathname}${u.search}${u.hash}` : u.toString();
  } catch {
    return rawUrl.replace(/([?&])token=[^&#]*/g, "$1").replace(/[?&]$/, "");
  }
}

class ListenerRegistry {
  private readonly map = new Map<string, Set<(ev: MessageEvent<string>) => void>>();

  add(type: string, cb: (ev: MessageEvent<string>) => void) {
    let set = this.map.get(type);
    if (!set) {
      set = new Set();
      this.map.set(type, set);
    }
    set.add(cb);
  }

  remove(type: string, cb: (ev: MessageEvent<string>) => void) {
    this.map.get(type)?.delete(cb);
  }

  dispatch(type: string, ev: MessageEvent<string>) {
    const set = this.map.get(type);
    if (!set) return;
    for (const cb of [...set]) cb(ev);
  }
}

let streamSeq = 0;

/**
 * Streaming SSE client for LAN transport: strips `?token=` and passes `Authorization: Bearer <token>`.
 * Uses `octo_sse_open` in Tauri native iOS, or `fetch` body streaming in a browser dev/test environment.
 */
export function createNativeSseEventSource(opts: SseEventSourceOptions): new (url: string | URL) => MinimalEventSource {
  const invoke = opts.invoke ?? invokeNative;
  const listen = opts.listen ?? listenNative;
  const fetchFn = opts.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));

  return class NativeSseEventSource implements MinimalEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readyState = 0;
    readonly url: string;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent<string>) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;

    private readonly listeners = new ListenerRegistry();
    private readonly streamId = `sse_${++streamSeq}_${Math.random().toString(36).slice(2, 8)}`;
    private readonly controller = new AbortController();
    private closed = false;
    private unsubs: (() => void)[] = [];

    constructor(rawUrl: string | URL) {
      this.url = stripTokenQuery(typeof rawUrl === "string" ? rawUrl : rawUrl.toString());
      if (opts.tauri ?? isTauri()) {
        void this.startNative();
      } else {
        void this.startBrowserStream();
      }
    }

    addEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
      this.listeners.add(type, listener);
    }

    removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
      this.listeners.remove(type, listener);
    }

    private isClosed(): boolean {
      return this.closed;
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 2;
      this.controller.abort();
      for (const unsub of this.unsubs) unsub();
      this.unsubs = [];
      if (opts.tauri ?? isTauri()) {
        void invoke<null>("octo_sse_close", { id: this.streamId }).catch(() => {});
      }
    }

    private emitFrame(eventType: string | null, data: string, lastEventId: string | null) {
      if (this.closed) return;
      const type = eventType || "message";
      const ev = new MessageEvent<string>(type, {
        data,
        lastEventId: lastEventId ?? "",
      });
      if (type === "message") this.onmessage?.(ev);
      this.listeners.dispatch(type, ev);
    }

    private fail(status?: number | null) {
      if (this.closed) return;
      if (status === 401) opts.onAuthError?.("device_not_paired");
      this.closed = true;
      this.readyState = 2;
      for (const unsub of this.unsubs) unsub();
      this.unsubs = [];
      this.onerror?.(new Event("error"));
    }

    private async startNative() {
      try {
        const origin = new URL(this.url).origin;
        await invoke<string>("octo_allow_origin", { origin });
        if (this.isClosed()) return;

        const [uOpen, uEvent, uErr, uClose] = await Promise.all([
          listen("octo-sse-open", (raw) => {
            const p = asSseOpen(raw);
            if (!p) return;
            if (p.id !== this.streamId || this.isClosed()) return;
            this.readyState = 1;
            this.onopen?.(new Event("open"));
          }),
          listen("octo-sse-event", (raw) => {
            const p = asSseFrame(raw);
            if (!p) return;
            if (p.id !== this.streamId || this.isClosed()) return;
            this.emitFrame(p.event, p.data, p.lastEventId);
          }),
          listen("octo-sse-error", (raw) => {
            const p = asSseError(raw);
            if (!p) return;
            if (p.id !== this.streamId || this.isClosed()) return;
            this.fail(p.status);
          }),
          listen("octo-sse-close", (raw) => {
            const p = asSseClose(raw);
            if (!p) return;
            if (p.id !== this.streamId || this.isClosed()) return;
            this.fail(null);
          }),
        ]);
        this.unsubs = [uOpen, uEvent, uErr, uClose];
        if (this.isClosed()) {
          for (const u of this.unsubs) u();
          this.unsubs = [];
          return;
        }
        const headers: Record<string, string> = {};
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
        await invoke<null>("octo_sse_open", { id: this.streamId, url: this.url, headers });
      } catch {
        this.fail(null);
      }
    }

    private async startBrowserStream() {
      try {
        const headers: Record<string, string> = { Accept: "text/event-stream" };
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
        const res = await fetchFn(this.url, { headers, signal: this.controller.signal });
        if (!res.ok || !res.body) {
          this.fail(res.status);
          return;
        }
        this.readyState = 1;
        this.onopen?.(new Event("open"));

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let evType: string | null = null;
        let dataLines: string[] = [];
        let hasData = false;
        let lastId: string | null = null;

        const dispatch = () => {
          if (hasData || dataLines.length > 0) {
            this.emitFrame(evType, dataLines.join("\n"), lastId);
          }
          evType = null;
          dataLines = [];
          hasData = false;
        };

        while (!this.closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r\n|\n|\r/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line === "") {
              dispatch();
              continue;
            }
            if (line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon >= 0 ? line.slice(0, colon) : line;
            const rawVal = colon >= 0 ? line.slice(colon + 1).replace(/^ /, "") : "";
            if (field === "event") evType = rawVal;
            else if (field === "data") {
              dataLines.push(rawVal);
              hasData = true;
            } else if (field === "id" && !rawVal.includes("\0")) {
              lastId = rawVal;
            }
          }
        }
        if (!this.closed) this.fail(null);
      } catch {
        if (!this.closed) this.fail(null);
      }
    }
  };
}

export type PollingEventSourceOptions = {
  token: string;
  fetchFn?: typeof fetch;
  onAuthError?: (code: string) => void;
  waitSeconds?: number;
};

/**
 * Long-poll EventSource adapter for Cloudflare Tunnel (`GET /v1/projects/{pid}/events/poll`).
 * Mirrors `apps/web/src/pollingEventSource.ts`: always strips `?token=` and uses `Authorization: Bearer`.
 */
export function createPollingEventSource(opts: PollingEventSourceOptions): new (url: string | URL) => MinimalEventSource {
  const fetchFn = opts.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const waitSec = opts.waitSeconds ?? 25;

  return class PollingEventSource implements MinimalEventSource {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readyState = 0;
    readonly url: string;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent<string>) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;

    private readonly listeners = new ListenerRegistry();
    private readonly controller = new AbortController();
    private closed = false;

    constructor(rawUrl: string | URL) {
      const stripped = stripTokenQuery(typeof rawUrl === "string" ? rawUrl : rawUrl.toString());
      this.url = stripped.replace(/\/events(\?|$)/, "/events/poll$1");
      void this.loop();
    }

    addEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
      this.listeners.add(type, listener);
    }

    removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void) {
      this.listeners.remove(type, listener);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 2;
      this.controller.abort();
    }

    private emitMessage(data: string) {
      const ev = new MessageEvent<string>("message", { data });
      this.onmessage?.(ev);
      this.listeners.dispatch("message", ev);
    }

    private isClosed(): boolean {
      return this.closed;
    }

    private async loop() {
      const headers = { Authorization: `Bearer ${opts.token}` };
      let streamId: string | null = null;
      while (!this.isClosed()) {
        try {
          if (!streamId) {
            const openRes = await fetchFn(this.url, { headers, signal: this.controller.signal });
            if (!openRes.ok) {
              if (openRes.status === 401) opts.onAuthError?.("device_not_paired");
              throw new Error(`poll open ${openRes.status}`);
            }
            const opened = (await openRes.json()) as { stream?: string; events?: unknown[] };
            if (!opened.stream) throw new Error("missing poll stream id");
            streamId = opened.stream;
            if (this.readyState !== 1) {
              this.readyState = 1;
              this.onopen?.(new Event("open"));
            }
            for (const ev of opened.events ?? []) {
              if (!this.isClosed()) this.emitMessage(JSON.stringify(ev));
            }
            continue;
          }

          const pollUrl = new URL(this.url, "http://localhost");
          pollUrl.searchParams.set("stream", streamId);
          pollUrl.searchParams.set("wait", String(waitSec));
          const target = this.url.startsWith("/") ? `${pollUrl.pathname}${pollUrl.search}` : pollUrl.toString();
          const pollRes = await fetchFn(target, { headers, signal: this.controller.signal });
          if (pollRes.status === 410) {
            streamId = null;
            continue;
          }
          if (!pollRes.ok) {
            if (pollRes.status === 401) opts.onAuthError?.("device_not_paired");
            throw new Error(`poll wait ${pollRes.status}`);
          }
          const data = (await pollRes.json()) as { events?: unknown[] };
          for (const ev of data.events ?? []) {
            if (!this.isClosed()) this.emitMessage(JSON.stringify(ev));
          }
        } catch {
          if (this.isClosed()) return;
          this.closed = true;
          this.readyState = 2;
          this.onerror?.(new Event("error"));
          return;
        }
      }
    }
  };
}

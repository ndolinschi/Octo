import assert from "node:assert/strict";
import test from "node:test";
import { createNativeSseEventSource, createPollingEventSource, stripTokenQuery } from "./nativeEventSource.ts";

test("stripTokenQuery removes query tokens while preserving other query parameters", () => {
  assert.equal(stripTokenQuery("http://192.168.1.5:8799/v1/projects/p1/events?token=secret"), "http://192.168.1.5:8799/v1/projects/p1/events");
  assert.equal(
    stripTokenQuery("http://192.168.1.5:8799/v1/projects/p1/terminal?session=abc&token=secret"),
    "http://192.168.1.5:8799/v1/projects/p1/terminal?session=abc",
  );
});

test("createNativeSseEventSource strips query token, passes Authorization header, and dispatches native events", async () => {
  const handlers = new Map<string, ((payload: unknown) => void)[]>();
  const opened: { id: string; url: string; headers: Record<string, string> }[] = [];
  const closedIds: string[] = [];

  const ES = createNativeSseEventSource({
    token: "octo_dev_tok",
    tauri: true,
    listen: async (ev: string, cb: (p: unknown) => void) => {
      const list = handlers.get(ev) ?? [];
      list.push(cb);
      handlers.set(ev, list);
      return () => {
        handlers.set(
          ev,
          (handlers.get(ev) ?? []).filter((f) => f !== cb),
        );
      };
    },
    invoke: async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      if (cmd === "octo_allow_origin") return "http://192.168.1.5:8799" as T;
      if (cmd === "octo_sse_open") {
        opened.push(args as { id: string; url: string; headers: Record<string, string> });
      } else if (cmd === "octo_sse_close") {
        closedIds.push(String(args?.id));
      }
      return undefined as T;
    },
  });

  const es = new ES("http://192.168.1.5:8799/v1/projects/p1/events?token=octo_dev_tok");
  const received: string[] = [];
  let isOpen = false;
  es.onopen = () => {
    isOpen = true;
  };
  es.onmessage = (ev) => {
    received.push(`msg:${ev.data}`);
  };
  es.addEventListener("pty.output", (ev) => {
    received.push(`pty:${ev.data}`);
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(opened.length, 1);
  assert.equal(opened[0]?.url, "http://192.168.1.5:8799/v1/projects/p1/events");
  assert.equal(opened[0]?.headers.Authorization, "Bearer octo_dev_tok");

  const id = opened[0]?.id ?? "";
  for (const h of handlers.get("octo-sse-open") ?? []) h({ id });
  for (const h of handlers.get("octo-sse-event") ?? []) h({ id, event: null, data: "one", lastEventId: "1" });
  for (const h of handlers.get("octo-sse-event") ?? []) h({ id, event: "pty.output", data: "ls\n", lastEventId: "2" });

  assert.equal(isOpen, true);
  assert.deepEqual(received, ["msg:one", "pty:ls\n"]);

  es.close();
  assert.deepEqual(closedIds, [id]);
});

test("createPollingEventSource polls events and resets stream on 410 stream_gone", async () => {
  const seenUrls: string[] = [];
  let step = 0;
  const ES = createPollingEventSource({
    token: "octo_dev_poll",
    waitSeconds: 5,
    fetchFn: async (input, init) => {
      seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(hdrs.Authorization, "Bearer octo_dev_poll");
      step++;
      if (step === 1) return new Response(JSON.stringify({ stream: "ps_1", events: [] }), { status: 200 });
      if (step === 2) return new Response(JSON.stringify({ events: [{ type: "ping" }] }), { status: 200 });
      if (step === 3) return new Response(JSON.stringify({ error: { code: "stream_gone" } }), { status: 410 });
      if (step === 4) return new Response(JSON.stringify({ stream: "ps_2", events: [{ type: "pong" }] }), { status: 200 });
      return new Response("down", { status: 503 });
    },
  });

  const es = new ES("https://abc.trycloudflare.com/v1/projects/p1/events?token=octo_dev_poll");
  const events: string[] = [];
  await new Promise<void>((resolve) => {
    es.onmessage = (ev) => events.push(ev.data);
    es.onerror = () => resolve();
  });

  assert.deepEqual(events, [JSON.stringify({ type: "ping" }), JSON.stringify({ type: "pong" })]);
  assert.equal(seenUrls[0], "https://abc.trycloudflare.com/v1/projects/p1/events/poll");
  assert.equal(
    seenUrls.some((u) => u.includes("token=")),
    false,
  );
});

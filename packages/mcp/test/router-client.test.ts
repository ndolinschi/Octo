import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { RouterBackedBackend } from "../src/backend.js";
import { RouterClient, RouterHttpError } from "../src/router-client.js";

describe("RouterBackedBackend", () => {
  it("sanitizes upstream error bodies", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ secret: "leak" }), { status: 502, headers: { "content-type": "application/json" } });

    const client = new RouterClient("http://127.0.0.1:1", fetchImpl);
    await assert.rejects(
      () => client.postJson("/x", {}),
      (e: unknown) => {
        assert.ok(e instanceof RouterHttpError);
        assert.equal(e.sanitized, "Octo router HTTP 502");
        assert.ok(e.body.includes("secret"));
        return true;
      },
    );
  });

  it("falls back on connection refusal without throwing", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("fetch failed: ECONNREFUSED");
    };
    const backend = new RouterBackedBackend("http://127.0.0.1:9");
    (backend as { client: RouterClient }).client = new RouterClient("http://127.0.0.1:9", fetchImpl);
    const res = await backend.routeRequest({ prompt: "hello" });
    assert.equal(res.backend, "standalone");
    assert.equal(res.router_fallback, true);
  });

  it("invalid JSON from router becomes 502 and triggers fallback", async () => {
    const fetchImpl: typeof fetch = async () => new Response("not-json{{{", { status: 200 });
    const backend = new RouterBackedBackend("http://127.0.0.1:9");
    (backend as { client: RouterClient }).client = new RouterClient("http://127.0.0.1:9", fetchImpl);
    const res = await backend.routeRequest({ prompt: "hello" });
    assert.equal(res.backend, "standalone");
    assert.equal(res.router_fallback, true);
  });

  it("sessionTelemetry does not throw on empty session", () => {
    const backend = new RouterBackedBackend("http://127.0.0.1:9");
    assert.equal(backend.sessionTelemetry("missing"), null);
    assert.equal(backend.sessionResource("missing"), null);
  });
});

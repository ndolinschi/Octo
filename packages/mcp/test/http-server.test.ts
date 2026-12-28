import assert from "node:assert/strict";
import type { Server } from "node:http";
import { describe, after, it } from "node:test";

import { createMcpHttpApp } from "../src/server.js";
import { resetSharedBackendForTests } from "../src/shared-backend.js";

async function listen(app: ReturnType<typeof createMcpHttpApp>["app"]): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    server,
    port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("HTTP MCP transport", () => {
  after(() => {
    resetSharedBackendForTests();
    delete process.env.OCTO_MCP_AUTH_TOKEN;
  });

  it("throws when binding non-loopback without auth token", () => {
    delete process.env.OCTO_MCP_AUTH_TOKEN;
    assert.throws(
      () =>
        createMcpHttpApp({
          host: "0.0.0.0",
          port: 8792,
        }),
      /OCTO_MCP_AUTH_TOKEN/,
    );
  });

  it("POST initialize creates session; DELETE closes it; enforces auth and origin", async () => {
    process.env.OCTO_MCP_AUTH_TOKEN = "test-auth-token";
    process.env.OCTO_MCP_MAX_SESSIONS = "2";

    const { app, sessions, sweepTimer } = createMcpHttpApp({
      host: "127.0.0.1",
      port: 0,
      authToken: "test-auth-token",
      maxSessions: 2,
    });
    const { port, close } = await listen(app);

    try {
      const badOrigin = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          origin: "http://evil.example.com",
          authorization: "Bearer test-auth-token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "t", version: "0" },
          },
        }),
      });
      assert.equal(badOrigin.status, 403);

      const noAuth = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(noAuth.status, 401);

      const initBody = {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      };

      const initRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-auth-token",
          origin: `http://127.0.0.1:${port}`,
        },
        body: JSON.stringify(initBody),
      });
      assert.equal(initRes.status, 200);
      const sessionId = initRes.headers.get("mcp-session-id");
      assert.ok(sessionId);
      assert.equal(sessions.size, 1);

      const delRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "DELETE",
        headers: { "mcp-session-id": sessionId!, authorization: "Bearer test-auth-token" },
      });
      assert.equal(delRes.status, 200);
      assert.equal(sessions.size, 0);

      await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-auth-token",
          origin: `http://127.0.0.1:${port}`,
        },
        body: JSON.stringify(initBody),
      });
      await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-auth-token",
          origin: `http://127.0.0.1:${port}`,
        },
        body: JSON.stringify(initBody),
      });
      const cap = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer test-auth-token",
          origin: `http://127.0.0.1:${port}`,
        },
        body: JSON.stringify(initBody),
      });
      assert.equal(cap.status, 503);
    } finally {
      clearInterval(sweepTimer);
      await close();
      delete process.env.OCTO_MCP_AUTH_TOKEN;
      delete process.env.OCTO_MCP_MAX_SESSIONS;
    }
  });
});

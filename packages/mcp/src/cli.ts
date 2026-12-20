#!/usr/bin/env node
import { parseArgs } from "node:util";

import { assertAuthForNonLoopbackBind } from "./http-security.js";
import { runSseServer, runStdioServer } from "./server.js";

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid --port: ${raw} (must be integer 1..65535)`);
  }
  const port = Number.parseInt(raw, 10);
  if (port < 1 || port > 65535) {
    throw new Error(`Invalid --port: ${raw} (must be integer 1..65535)`);
  }
  return port;
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(
      [
        "octo-mcp — Octo MCP server (stdio or SSE/HTTP)",
        "",
        "Usage: octo-mcp [--transport stdio|sse] [--host HOST] [--port PORT] [--router-url URL]",
        "",
        "Environment:",
        "  OCTO_ROUTER_URL, OCTO_MCP_AUTH_TOKEN, OCTO_MCP_MAX_SESSIONS,",
        "  OCTO_MCP_SESSION_IDLE_MS, OCTO_MCP_ALLOWED_HOSTS, OCTO_MCP_ALLOWED_ORIGINS",
        "",
      ].join("\n"),
    );
    return;
  }

  const { values } = parseArgs({
    options: {
      transport: { type: "string", default: "stdio" },
      port: { type: "string", default: "8792" },
      host: { type: "string", default: "127.0.0.1" },
      "router-url": { type: "string" },
    },
    allowPositionals: false,
  });

  const routerUrl = values["router-url"] ?? process.env.OCTO_ROUTER_URL;
  const transport = values.transport ?? "stdio";
  const host = values.host ?? "127.0.0.1";

  if (transport === "stdio") {
    await runStdioServer(routerUrl);
    return;
  }
  if (transport === "sse") {
    assertAuthForNonLoopbackBind(host);
    const port = parsePort(values.port ?? "8792");
    await runSseServer(host, port, routerUrl);
    return;
  }
  throw new Error(`Unknown --transport ${transport} (expected stdio or sse)`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

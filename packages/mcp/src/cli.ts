#!/usr/bin/env node
import { parseArgs } from "node:util";

import { runSseServer, runStdioServer } from "./server.js";

async function main(): Promise<void> {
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

  if (transport === "stdio") {
    await runStdioServer(routerUrl);
    return;
  }
  if (transport === "sse") {
    const port = Number(values.port);
    if (!Number.isFinite(port) || port <= 0) {
      throw new Error(`Invalid --port: ${values.port}`);
    }
    await runSseServer(values.host ?? "127.0.0.1", port, routerUrl);
    return;
  }
  throw new Error(`Unknown --transport ${transport} (expected stdio or sse)`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

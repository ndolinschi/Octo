import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { StandaloneBackend } from "../src/backend.js";
import { createOctoMcpServer } from "../src/server.js";

async function withClient(
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const server = createOctoMcpServer(new StandaloneBackend());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

describe("MCP protocol e2e", () => {
  it("lists octo tools", async () => {
    await withClient(async (client) => {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "octo_compose_step",
        "octo_escalate_step",
        "octo_manage_context",
        "octo_route_request",
        "octo_session_telemetry",
      ]);
    });
  });

  it("calls route + compose + telemetry + resources", async () => {
    await withClient(async (client) => {
      const route = await client.callTool({
        name: "octo_route_request",
        arguments: {
          prompt: "refactor payment service and add tests",
          preset: "quality_q97",
          model_version: "v7",
        },
      });
      assert.notEqual(route.isError, true);

      const compose = await client.callTool({
        name: "octo_compose_step",
        arguments: {
          session_id: "mcp-e2e",
          prompt: "run grep on logs",
          telemetry: {
            step_idx: 0,
            tokens_in: 800,
            tokens_out: 200,
            consecutive_test_failures: 0,
            tool_calls_without_progress: 0,
            files_touched_count: 0,
            services_touched_count: 0,
            reasoning_tokens_by_rung: { "0": 50 },
          },
        },
      });
      assert.notEqual(compose.isError, true);

      const telem = await client.callTool({
        name: "octo_session_telemetry",
        arguments: { session_id: "mcp-e2e" },
      });
      assert.notEqual(telem.isError, true);

      const presets = await client.readResource({ uri: "octo://config/presets" });
      assert.ok(presets.contents[0]?.text?.includes("quality_q97"));

      const sessionRes = await client.readResource({ uri: "octo://sessions/mcp-e2e" });
      assert.ok(sessionRes.contents[0]?.text?.includes("mcp-e2e"));
    });
  });
});
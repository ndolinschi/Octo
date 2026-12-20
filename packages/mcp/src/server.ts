import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import { createBackend, type OctoBackend } from "./backend.js";
import { cascadeModeSchema, mlSignalSchema, sessionStateSchema, shortSessionFieldsSchema, stepTelemetrySchema } from "./schemas.js";

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: data as Record<string, unknown>,
  };
}

export function createOctoMcpServer(backend?: OctoBackend): McpServer {
  const api = backend ?? createBackend();
  const server = new McpServer({ name: "octo-mcp", version: "0.1.0" }, { capabilities: { resources: {} } });

  server.registerTool(
    "octo_route_request",
    {
      description: "Layer 1 ML routing: tier, reasoning effort, execution mode, probabilities, and provider strategy.",
      inputSchema: {
        prompt: z.string(),
        messages: z.array(z.record(z.string(), z.unknown())).optional(),
        tools: z.array(z.record(z.string(), z.unknown())).optional(),
        preset: z.string().optional(),
        model_version: z.string().optional(),
        cascade_mode: cascadeModeSchema.optional(),
      },
    },
    async (args) =>
      jsonResult(
        await api.routeRequest({
          prompt: args.prompt,
          ...(args.messages !== undefined ? { messages: args.messages } : {}),
          ...(args.tools !== undefined ? { tools: args.tools } : {}),
          ...(args.preset !== undefined ? { preset: args.preset } : {}),
          ...(args.model_version !== undefined ? { model_version: args.model_version } : {}),
          ...(args.cascade_mode !== undefined ? { cascade_mode: args.cascade_mode } : {}),
        }),
      ),
  );

  server.registerTool(
    "octo_escalate_step",
    {
      description: "Layer 2: 2D escalation ladder decision (sticky ratchet, circuit breakers, subagent/swarm).",
      inputSchema: {
        session_id: z.string(),
        telemetry: stepTelemetrySchema,
        ml_signal: mlSignalSchema.optional(),
        ...shortSessionFieldsSchema,
        turn_index: z.number().int().positive().optional(),
        warm_cache: z.boolean().optional(),
      },
    },
    async (args) => {
      const tel = {
        ...args.telemetry,
        reasoning_tokens_by_rung: Object.fromEntries(Object.entries(args.telemetry.reasoning_tokens_by_rung).map(([k, v]) => [Number(k), v])),
      };
      return jsonResult(
        await api.escalateStep({
          session_id: args.session_id,
          telemetry: tel,
          ...(args.ml_signal !== undefined ? { ml_signal: args.ml_signal } : {}),
          ...(args.cache_ttl !== undefined ? { cache_ttl: args.cache_ttl } : {}),
          ...(args.min_cache_prefix_tokens !== undefined ? { min_cache_prefix_tokens: args.min_cache_prefix_tokens } : {}),
          ...(args.declared_short_task !== undefined ? { declared_short_task: args.declared_short_task } : {}),
          ...(args.expected_turns_hint !== undefined ? { expected_turns_hint: args.expected_turns_hint } : {}),
          ...(args.turn_index !== undefined ? { turn_index: args.turn_index } : {}),
          ...(args.warm_cache !== undefined ? { warm_cache: args.warm_cache } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "octo_manage_context",
    {
      description: "Layer 3: hybrid context management (cliff guard, action, economics, compression plan).",
      inputSchema: {
        session_id: z.string().optional(),
        state: sessionStateSchema,
        pricing_profile: z.string().optional(),
        next_step_tokens_in: z.number().int().nonnegative().optional(),
        ...shortSessionFieldsSchema,
        turn_index: z.number().int().positive().optional(),
        warm_cache: z.boolean().optional(),
      },
    },
    async (args) =>
      jsonResult(
        await api.manageContext({
          state: {
            context_tokens: args.state.context_tokens,
            tool_output_tokens: args.state.tool_output_tokens,
            maskable_tool_tokens: args.state.maskable_tool_tokens,
            stale_turn_ratio: args.state.stale_turn_ratio,
            topic_similarity_drop: args.state.topic_similarity_drop,
            estimated_remaining_turns: args.state.estimated_remaining_turns,
            cache_hit_streak: args.state.cache_hit_streak,
            upcoming_tool_tokens: args.state.upcoming_tool_tokens,
            ...(args.state.avg_new_tokens_per_turn !== undefined ? { avg_new_tokens_per_turn: args.state.avg_new_tokens_per_turn } : {}),
            ...(args.state.avg_out_tokens_per_turn !== undefined ? { avg_out_tokens_per_turn: args.state.avg_out_tokens_per_turn } : {}),
            ...(args.state.turns_since_last_action !== undefined ? { turns_since_last_action: args.state.turns_since_last_action } : {}),
            ...(args.state.cache_ttl !== undefined ? { cache_ttl: args.state.cache_ttl } : {}),
            ...(args.state.min_cache_prefix_tokens !== undefined ? { min_cache_prefix_tokens: args.state.min_cache_prefix_tokens } : {}),
            ...(args.state.declared_short_task !== undefined ? { declared_short_task: args.state.declared_short_task } : {}),
            ...(args.state.expected_turns_hint !== undefined ? { expected_turns_hint: args.state.expected_turns_hint } : {}),
            ...(args.state.turn_index !== undefined ? { turn_index: args.state.turn_index } : {}),
          },
          ...(args.session_id !== undefined ? { session_id: args.session_id } : {}),
          ...(args.pricing_profile !== undefined ? { pricing_profile: args.pricing_profile } : {}),
          ...(args.next_step_tokens_in !== undefined ? { next_step_tokens_in: args.next_step_tokens_in } : {}),
          ...(args.cache_ttl !== undefined ? { cache_ttl: args.cache_ttl } : {}),
          ...(args.min_cache_prefix_tokens !== undefined ? { min_cache_prefix_tokens: args.min_cache_prefix_tokens } : {}),
          ...(args.declared_short_task !== undefined ? { declared_short_task: args.declared_short_task } : {}),
          ...(args.expected_turns_hint !== undefined ? { expected_turns_hint: args.expected_turns_hint } : {}),
          ...(args.turn_index !== undefined ? { turn_index: args.turn_index } : {}),
          ...(args.warm_cache !== undefined ? { warm_cache: args.warm_cache } : {}),
        }),
      ),
  );

  server.registerTool(
    "octo_compose_step",
    {
      description: "Unified L1 → L3 → L2 step orchestration with session economics.",
      inputSchema: {
        session_id: z.string().optional(),
        prompt: z.string(),
        telemetry: stepTelemetrySchema,
        remaining_turns_est: z.number().int().positive().optional(),
        stale_turn_ratio: z.number().min(0).max(1).optional(),
        topic_similarity_drop: z.number().min(0).max(1).optional(),
        upcoming_tool_tokens: z.number().int().nonnegative().optional(),
        enable_layer2: z.boolean().optional(),
        enable_layer3: z.boolean().optional(),
        ...shortSessionFieldsSchema,
      },
    },
    async (args) => {
      const tel = {
        ...args.telemetry,
        reasoning_tokens_by_rung: Object.fromEntries(Object.entries(args.telemetry.reasoning_tokens_by_rung).map(([k, v]) => [Number(k), v])),
      };
      return jsonResult(
        await api.composeStep({
          prompt: args.prompt,
          telemetry: tel,
          ...(args.session_id !== undefined ? { session_id: args.session_id } : {}),
          ...(args.remaining_turns_est !== undefined ? { remaining_turns_est: args.remaining_turns_est } : {}),
          ...(args.stale_turn_ratio !== undefined ? { stale_turn_ratio: args.stale_turn_ratio } : {}),
          ...(args.topic_similarity_drop !== undefined ? { topic_similarity_drop: args.topic_similarity_drop } : {}),
          ...(args.upcoming_tool_tokens !== undefined ? { upcoming_tool_tokens: args.upcoming_tool_tokens } : {}),
          ...(args.enable_layer2 !== undefined ? { enable_layer2: args.enable_layer2 } : {}),
          ...(args.enable_layer3 !== undefined ? { enable_layer3: args.enable_layer3 } : {}),
          ...(args.cache_ttl !== undefined ? { cache_ttl: args.cache_ttl } : {}),
          ...(args.min_cache_prefix_tokens !== undefined ? { min_cache_prefix_tokens: args.min_cache_prefix_tokens } : {}),
          ...(args.declared_short_task !== undefined ? { declared_short_task: args.declared_short_task } : {}),
          ...(args.expected_turns_hint !== undefined ? { expected_turns_hint: args.expected_turns_hint } : {}),
        }),
      );
    },
  );

  server.registerTool(
    "octo_session_telemetry",
    {
      description: "Session telemetry and economics summary.",
      inputSchema: {
        session_id: z.string(),
      },
    },
    async ({ session_id }) => {
      const t = api.sessionTelemetry(session_id);
      if (!t) {
        return {
          content: [{ type: "text", text: `Unknown session: ${session_id}` }],
          isError: true,
        };
      }
      return jsonResult(t);
    },
  );

  server.registerResource(
    "octo-config-presets",
    "octo://config/presets",
    {
      title: "Octo router presets and pricing profiles",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "octo://config/presets",
          mimeType: "application/json",
          text: JSON.stringify(api.presetsResource(), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "octo-session-snapshot",
    new ResourceTemplate("octo://sessions/{sessionId}", { list: undefined }),
    {
      title: "Live Octo session telemetry",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const rawId = variables.sessionId;
      const sessionId = (Array.isArray(rawId) ? rawId[0] : rawId) ?? uri.href.replace(/^octo:\/\/sessions\//, "");
      const snap = api.sessionResource(sessionId);
      if (!snap) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify({ error: "session_not_found", session_id: sessionId }),
            },
          ],
        };
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(snap, null, 2),
          },
        ],
      };
    },
  );

  return server;
}

export async function runStdioServer(routerUrl?: string): Promise<void> {
  const server = createOctoMcpServer(createBackend(routerUrl));
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

export async function runSseServer(host: string, port: number, routerUrl?: string): Promise<void> {
  const app = createMcpExpressApp();
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; open: number; lastActive: number }>();

  app.post("/mcp", async (req: Request, res: Response) => {
    try {
      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      const existing = sessionId ? sessions.get(sessionId) : undefined;

      if (existing) {
        await existing.transport.handleRequest(req, res, req.body);
        return;
      }
      if (!sessionId && isInitializeRequest(req.body)) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (sid) => {
            sessions.set(sid, { transport, open: 0, lastActive: Date.now() });
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) {
            sessions.delete(sid);
          }
        };
        const server = createOctoMcpServer(createBackend(routerUrl));
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: No valid session ID provided" },
        id: null,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
      throw err;
    }
  });

  app.get("/mcp", (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").send("Method Not Allowed");
  });

  await new Promise<void>((resolve) => {
    app.listen(port, host, () => {
      process.stderr.write(`octo-mcp SSE/HTTP listening on http://${host}:${port}/mcp\n`);
      resolve();
    });
  });
}

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const pkgDir = dirname(fileURLToPath(import.meta.url));
const cli = join(pkgDir, "..", "dist", "cli.js");
const distConfig = join(pkgDir, "..", "dist", "engine", "config.js");

function runNode(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, OCTO_MCP_AUTH_TOKEN: undefined } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += String(c);
    });
    child.stderr.on("data", (c) => {
      stderr += String(c);
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function writeStdioRpc(requests: object[]): Promise<{ code: number | null; lines: string[] }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, OCTO_MCP_AUTH_TOKEN: undefined },
    });
    let buf = "";
    const lines: string[] = [];
    child.stdout.on("data", (chunk) => {
      buf += String(chunk);
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          lines.push(line);
        }
      }
    });
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
    child.on("close", (code) => resolve({ code, lines }));
  });
}

function assertDistBuilt(): void {
  assert.ok(
    existsSync(cli),
    "missing packages/mcp/dist/cli.js — run `pnpm --filter @octo/mcp run build` before tests (CI runs build then test)",
  );
}

describe("compiled dist/cli.js smoke", () => {
  it("--help exits 0", async () => {
    assertDistBuilt();
    const r = await runNode(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /octo-mcp/);
  });

  it("loadBundledConfig reads dist/data/*.json", async () => {
    assertDistBuilt();
    assert.ok(existsSync(distConfig), `missing ${distConfig} after build`);
    const mod = (await import(distConfig)) as typeof import("../src/engine/config.js");
    const v7 = mod.loadBundledConfig("v7");
    assert.ok(v7.presets.quality_q97);
  });

  it("stdio MCP initialize + tools/list + route loads compiled stack", async () => {
    assertDistBuilt();
    const { code, lines } = await writeStdioRpc([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "dist-smoke", version: "0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "octo_route_request",
          arguments: { prompt: "fix unit test" },
        },
      },
    ]);
    assert.equal(code, 0);
    const parsed = lines.map((l) => JSON.parse(l) as { id?: number; result?: unknown });
    const init = parsed.find((m) => m.id === 1);
    const tools = parsed.find((m) => m.id === 2) as { result?: { tools?: { name: string }[] } };
    const route = parsed.find((m) => m.id === 3) as { result?: { content?: { text?: string }[] } };
    assert.ok(init?.result);
    assert.ok(tools?.result?.tools?.some((t) => t.name === "octo_route_request"));
    assert.ok(route?.result?.content?.[0]?.text?.includes("tier"));
  });
});

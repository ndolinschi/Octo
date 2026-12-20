import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const pkgDir = dirname(fileURLToPath(import.meta.url));
const cli = join(pkgDir, "..", "dist", "cli.js");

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

describe("compiled dist/cli.js smoke", () => {
  it("--help exits 0", async () => {
    const r = await runNode(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /octo-mcp/);
  });
});

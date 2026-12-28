// CI must exercise @octo/mcp build + dist smoke (regression: package shipped without workflow coverage).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");

test("@octo/mcp tsconfig keeps monorepo strict optional-property parity", () => {
  const base = JSON.parse(readFileSync(join(root, "tsconfig.base.json"), "utf8"));
  const mcp = JSON.parse(readFileSync(join(root, "packages/mcp/tsconfig.json"), "utf8"));
  assert.equal(base.compilerOptions.exactOptionalPropertyTypes, true);
  assert.notEqual(mcp.compilerOptions?.exactOptionalPropertyTypes, false);
  assert.equal(mcp.extends, "../../tsconfig.base.json");
});

test("ci workflow runs @octo/mcp build, test, lint, and format:check", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const needles = [
    "pnpm --filter @octo/mcp run build",
    "pnpm --filter @octo/mcp test",
    "pnpm --filter @octo/mcp run lint",
    "pnpm --filter @octo/mcp run format:check",
    "bash scripts/check-ml-composition-counters.sh",
  ];
  for (const line of needles) {
    assert.ok(ci.includes(line), `missing CI step: ${line}`);
  }
});
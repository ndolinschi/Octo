// Prove scripts/check-ml-composition-counters.sh fails on unchecked token +=
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = join(import.meta.dirname, "..");
const script = join(root, "scripts/check-ml-composition-counters.sh");

test("check-ml-composition-counters passes on main tree", () => {
  execFileSync("bash", [script], { stdio: "pipe", cwd: root });
});

test("check-ml-composition-counters fails on synthetic self.live_context_tokens +=", () => {
  const dir = mkdtempSync(join(tmpdir(), "octo-ml-counters-"));
  const layer2 = join(dir, "layer2.rs");
  const session = join(dir, "session.rs");
  writeFileSync(layer2, "fn x() { self.live_context_tokens += 1; }\n");
  writeFileSync(session, "// clean\n");
  const patched = readFileSync(script, "utf8")
    .replace(
      /TARGETS=\([^)]+\)/s,
      `TARGETS=(
  "${layer2}"
  "${session}"
)`,
    );
  const run = join(dir, "check.sh");
  writeFileSync(run, patched, { mode: 0o755 });
  assert.throws(() => execFileSync("bash", [run], { stdio: "pipe" }), (err) => {
    assert.equal(err.status, 1);
    return true;
  });
});
import assert from "node:assert/strict";
import test from "node:test";
import { createDemoBridge } from "./bridge";

// `?demo=tour` is what people are shown: these are the things that must not slip back into it.
Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { search: "?demo=tour", hash: "" } } });

test("the tour has short project names, no fixtures and nothing that failed", async () => {
  const bridge = createDemoBridge({ seed: "tour" });
  const projects = await bridge.listProjects();
  assert.deepEqual(projects.map((p) => p.name).sort(), [
    "Atlas API",
    "Design tokens",
    "Docs site",
    "Infrastructure",
    "Ledger",
    "Orbit mobile",
    "Release notes",
  ]);
  for (const p of projects)
    for (const s of (await bridge.listSessions?.(p.id)) ?? []) if (s.kind === "main") assert.notEqual(s.state, "failed", `${p.name}: ${s.title}`);
});

test("every changed file of the tour has a diff to show, and only the two approvals wait", async () => {
  const bridge = createDemoBridge({ seed: "tour" });
  const atlas = (await bridge.listProjects()).find((p) => p.name === "Atlas API");
  assert.ok(atlas);
  const files = ((await bridge.listChanges?.(atlas.id)) ?? []).flatMap((t) => t.files);
  assert.ok(files.length > 0);
  for (const f of files) assert.equal(f.note, "", f.path);
  assert.equal((await bridge.listApprovals?.(atlas.id))?.length, 2);
  assert.equal((await bridge.listInputs?.(atlas.id))?.length ?? 0, 0);
});

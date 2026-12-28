import type { Bridge } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { takeSideQuestion } from "../../state/workspace/sideStart";
import { runSlash } from "./slashRun";

test("runSlash /memory opens memory tool when enabled and shows notice when blocked", async () => {
  const opened: string[] = [];
  const notes: { kind: string; text?: string }[] = [];
  const base = {
    bridge: {} as Bridge,
    projectId: "prj_1",
    mode: null,
    openModel: () => undefined,
    openTool: (t: "review" | "memory" | "side") => opened.push(t),
    openSettings: () => undefined,
    push: (note: { kind: string; text?: string }) => notes.push(note),
    rewindLast: undefined,
  };

  assert.equal(await runSlash({ ...base, memoryBlocked: false }, "memory", ""), true);
  assert.deepEqual(opened, ["memory"]);
  assert.equal(notes.length, 0);

  assert.equal(await runSlash({ ...base, memoryBlocked: true }, "memory", ""), true);
  assert.deepEqual(opened, ["memory"]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.kind, "info");
  assert.match(notes[0]?.text ?? "", /Memory is disabled/);
});

test("runSlash /btw queues the question and opens the side tool tab", async () => {
  const opened: string[] = [];
  const base = {
    bridge: {} as Bridge,
    projectId: "prj_btw",
    mode: null,
    openModel: () => undefined,
    openTool: (t: "review" | "memory" | "side") => opened.push(t),
    openSettings: () => undefined,
    push: () => undefined,
    rewindLast: undefined,
  };

  assert.equal(await runSlash(base, "btw", "How does backoff work?"), true);
  assert.deepEqual(opened, ["side"]);
  assert.equal(takeSideQuestion("prj_btw"), "How does backoff work?");
  assert.equal(takeSideQuestion("prj_btw"), null);
});

test("runSlash /mode switches safe session modes and blocks unconfirmed bypass", async () => {
  const chosen: string[] = [];
  const notes: { kind: string; text?: string }[] = [];
  const base = {
    bridge: {} as Bridge,
    projectId: "prj_mode",
    mode: {
      value: "default",
      enforcement: "octo" as const,
      sessionBacked: true,
      isDefault: true,
      modes: [
        { id: "default", label: "Ask before edits", group: "builtin" as const, source: "builtin" as const, enforcement: "octo" as const },
        { id: "plan", label: "Plan", group: "builtin" as const, source: "builtin" as const, enforcement: "octo" as const },
        {
          id: "bypass",
          label: "Bypass permissions",
          group: "builtin" as const,
          source: "builtin" as const,
          enforcement: "octo" as const,
          requires_confirmation: true,
        },
      ],
      choose: (m: string) => {
        chosen.push(m);
      },
      cycle: () => undefined,
    },
    openModel: () => undefined,
    openTool: () => undefined,
    openSettings: () => undefined,
    push: (note: { kind: string; text?: string }) => notes.push(note),
    rewindLast: undefined,
  };

  assert.equal(await runSlash(base, "mode", "plan"), true);
  assert.deepEqual(chosen, ["plan"]);

  assert.equal(await runSlash(base, "mode", "bypass"), true);
  assert.deepEqual(chosen, ["plan"]);
  assert.match(notes[0]?.text ?? "", /requires confirmation/i);
});

test("runSlash /mode takes a name's start and answers with names, never ids", async () => {
  const chosen: string[] = [];
  const notes: { kind: string; text?: string }[] = [];
  const modes = [
    { id: "default", label: "Ask before edits" },
    { id: "accept_edits", label: "Accept edits" },
    { id: "acp:dontAsk", label: "Don't ask" },
    { id: "mod:docs-writer", label: "Docs writer" },
  ].map((m) => ({ ...m, group: "builtin" as const, source: "builtin" as const, enforcement: "octo" as const }));
  const base = {
    bridge: {} as Bridge,
    projectId: "prj_mode",
    mode: {
      value: "default",
      enforcement: "octo" as const,
      sessionBacked: true,
      isDefault: true,
      modes,
      choose: (m: string) => {
        chosen.push(m);
      },
      cycle: () => undefined,
    },
    openModel: () => undefined,
    openTool: () => undefined,
    openSettings: () => undefined,
    push: (note: { kind: string; text?: string }) => notes.push(note),
    rewindLast: undefined,
  };

  await runSlash(base, "mode", "ask before");
  await runSlash(base, "mode", "Accept");
  assert.deepEqual(chosen, ["default", "accept_edits"]);
  // "Ask" is the read-only project mode, not offered here: it must not pick the editing "Ask before edits".
  await runSlash(base, "mode", "Ask");
  await runSlash(base, "mode", "foo");
  assert.deepEqual(chosen, ["default", "accept_edits"]);
  const names = "Use /mode with one of: Ask before edits, Accept edits, Don't ask, Docs writer.";
  assert.deepEqual(
    notes.map((n) => n.text),
    [names, names],
  );
});

test("a device without the full workspace is answered without a request", async () => {
  const notes: { kind: string; text?: string }[] = [];
  const calls: string[] = [];
  const bridge = { compactNow: async () => void calls.push("compact") } as unknown as Bridge;
  const base = {
    bridge,
    projectId: "prj_1",
    mode: null,
    openModel: () => undefined,
    openTool: () => undefined,
    openSettings: () => calls.push("settings"),
    push: (note: { kind: string; text?: string }) => notes.push(note),
    rewindLast: undefined,
    device: { readOnly: false, permissions: ["send", "answer", "stop"] },
  };

  for (const name of ["compact", "clear", "remember", "settings"]) assert.equal(await runSlash(base, name, "x"), true);
  assert.deepEqual(calls, []);
  assert.equal(notes.length, 4);
  assert.match(notes[0]?.text ?? "", /on your computer/);
});

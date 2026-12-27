import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Approval } from "@octo/agent-client";
import { useAnswers } from "./ApprovalCard";

const base: Approval = {
  id: "a",
  agent_id: "agent-1",
  agent_label: "Atlas API",
  turn_id: 1,
  kind: "command",
  title: "git commit",
  detail: { command: "git commit" },
  created_at: new Date().toISOString(),
};

/** The action row's buttons as [label, filled], for a card whose note field holds `note`. */
function buttons(note: string, approval: Approval = base): [string, boolean][] {
  function Row() {
    const card = { busy: null, alwaysOpen: false, note, act: () => undefined, choose: () => undefined };
    const a = useAnswers(approval, "Atlas API", card as unknown as Parameters<typeof useAnswers>[2]);
    return createElement(Fragment, null, a.primary, a.alternatives, a.destructive);
  }
  return [...renderToStaticMarkup(createElement(Row)).matchAll(/<button[^>]*class="([^"]*)"[^>]*><span[^>]*>([^<]*)<\/span>/g)].map((m) => [
    m[2] ?? "",
    (m[1] ?? "").includes("bg-primary"),
  ]);
}

const filled = (list: [string, boolean][]) => list.filter(([, on]) => on).map(([label]) => label);

test("a note moves the filled button to the denial, which is what sends it (D17)", () => {
  assert.deepEqual(filled(buttons("")), ["Allow once"]);
  assert.deepEqual(filled(buttons("  ")), ["Allow once"]);
  assert.deepEqual(filled(buttons("yes, but no commit")), ["Deny with note"]);
});

test("an agent's own options follow the same rule", () => {
  const acp: Approval = {
    ...base,
    kind: "acp",
    detail: {
      options: [
        { id: "y", label: "Yes", kind: "allow_once" },
        { id: "n", label: "No", kind: "reject_once" },
      ],
    },
  };
  assert.deepEqual(filled(buttons("", acp)), ["Yes"]);
  assert.deepEqual(filled(buttons("not that file", acp)), ["No with note"]);
});

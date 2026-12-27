import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Approval } from "@octo/agent-client";
import { ApprovalCard, useAnswers } from "./ApprovalCard";
import { useApprovalCard } from "./useApprovalCard";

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

test("an agent's own request offers no note: its permission reply cannot carry one", () => {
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
  const card = (approval: Approval) =>
    renderToStaticMarkup(createElement(ApprovalCard, { approval, resolution: null, onResolve: () => Promise.resolve(), onResolved: () => undefined }));
  assert.match(card(base), /data-note-toggle/);
  assert.doesNotMatch(card(acp), /data-note-toggle/);
  assert.deepEqual(filled(buttons("", acp)), ["Yes"]);
});

/** What Enter on the card itself sends while the note field holds `note`. */
function enter(note: string, approval: Approval): unknown {
  // The key handler asks whether its target is a field; Node has no DOM, so any constructor `card` is no instance of will do.
  Object.assign(globalThis, { HTMLElement: Map });
  const card = {} as HTMLElement;
  const sent: unknown[] = [];
  function Probe() {
    const c = useApprovalCard({
      approval,
      card: { current: card },
      focusOnArrival: false,
      onResolve: (_id, answer) => {
        sent.push(answer);
        return Promise.resolve();
      },
      onResolved: () => undefined,
    });
    // A server render applies a state set while rendering, so the handler below sees the note.
    if (c.note !== note) c.setNote(note);
    else c.onKeyDown({ key: "Enter", target: card, preventDefault: () => undefined } as unknown as Parameters<typeof c.onKeyDown>[0]);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return sent[0];
}

test("Enter on the card never allows while the note says something", () => {
  const acp: Approval = {
    ...base,
    kind: "acp",
    detail: {
      options: [
        { id: "y", label: "Always allow", kind: "allow_always" },
        { id: "n", label: "Reject", kind: "reject_once" },
      ],
    },
  };
  assert.deepEqual(enter("  ", base), { decision: "allow" });
  assert.deepEqual(enter("do not run that", base), { decision: "deny", note: "do not run that" });
  assert.deepEqual(enter("", acp), { decision: "allow", option_id: "y" });
  assert.deepEqual(enter("do not run that", acp), { decision: "deny", option_id: "n", note: "do not run that" });
});

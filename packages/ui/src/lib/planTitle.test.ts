import assert from "node:assert/strict";
import test from "node:test";
import { isAgentPlanPath, planTitle } from "./planTitle";

test("a bold or heading 'Plan…' first line becomes the title and leaves the body", () => {
  assert.deepEqual(planTitle("**Plan: retry failed webhooks with backoff**\n\n1. Add withRetry"), {
    title: "Plan: retry failed webhooks with backoff",
    body: "1. Add withRetry",
  });
  assert.deepEqual(planTitle("\n## Plan\n- a\n- b"), { title: "Plan", body: "- a\n- b" });
  assert.deepEqual(planTitle("# Plan — release checklist #\n\ntext"), { title: "Plan — release checklist", body: "text" });
  assert.deepEqual(planTitle("# План: PCMS Portal, Фаза 1 «данные в БД»\n\nЦель."), {
    title: "План: PCMS Portal, Фаза 1 «данные в БД»",
    body: "Цель.",
  });
  assert.deepEqual(planTitle("**План (фаза 2)**\n\n- шаг 1"), {
    title: "План (фаза 2)",
    body: "- шаг 1",
  });
  assert.deepEqual(planTitle("# План\n\nДетали"), { title: "План", body: "Детали" });
});

test("text that does not open with its own Plan line keeps the plain title and is shown whole", () => {
  const text = "1. Add withRetry\n2. Run the tests";
  assert.deepEqual(planTitle(text), { title: "Plan", body: text });
  assert.deepEqual(planTitle("**Planned work** is below"), { title: "Plan", body: "**Planned work** is below" });
  assert.deepEqual(planTitle("# Планирование релиза\n- a"), { title: "Plan", body: "# Планирование релиза\n- a" });
  assert.deepEqual(planTitle("# Release checklist\n- a"), { title: "Plan", body: "# Release checklist\n- a" });
  assert.deepEqual(planTitle(""), { title: "Plan", body: "" });
});

test("isAgentPlanPath identifies Copilot and Claude private plan files", () => {
  assert.equal(isAgentPlanPath("/Users/u/.copilot/session-state/b73d9d37-1b9c-4bc9-a00f-db60dabbe407/plan.md"), true);
  assert.equal(isAgentPlanPath("/Users/u/.claude/plans/phase1.md"), true);
  assert.equal(isAgentPlanPath("C:\\Users\\u\\.copilot\\session-state\\abc\\plan.md"), true);
  assert.equal(isAgentPlanPath("  .claude/plans/release.md  "), true);
  assert.equal(isAgentPlanPath("/Users/u/repo/plan.md"), false);
  assert.equal(isAgentPlanPath("/Users/u/.copilot/config.json"), false);
  assert.equal(isAgentPlanPath("/Users/u/.claude/plans/notes.txt"), false);
  assert.equal(isAgentPlanPath(""), false);
});

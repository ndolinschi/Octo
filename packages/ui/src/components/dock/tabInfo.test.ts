import { emptyProjectState, withSessions, type ProjectState } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { fileKey } from "../../lib/files";
import { agentTab, browserTab, CHAT, fileTab, planTab, pluginTab, sessionTab, terminalTab, toolTab } from "../../state/workspace/layout";
import { GLYPH } from "../primitives/glyphs";
import { conversationLabel, tabInfo } from "./tabInfo";

function stateWithSession(over: Partial<ProjectState["sessions"]["list"][number]> = {}): ProjectState {
  const session = {
    id: "ses_2",
    kind: "main" as const,
    title: "Plan the release",
    state: "idle" as const,
    model: "claude-sonnet-5-5",
    started_at: "2026-11-16T00:00:00Z",
    last_activity_at: "2026-11-16T00:00:00Z",
    exchanges: 1,
    children: 0,
    current: false,
    default: false,
    archived: false,
    root_agent_id: "agt_2",
    can_message: true,
    ...over,
  };
  return withSessions(emptyProjectState(), [session]);
}

test("tabInfo shows a main session tab's own title and state instead of repeating the project name", () => {
  const info = tabInfo(sessionTab("ses_2"), {
    state: stateWithSession({ title: "Fix upload race", state: "working" }),
    projectName: "Atlas",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.equal(info.label, "Fix upload race");
  assert.equal(info.detail, undefined);
  assert.equal(info.title, "Atlas: Fix upload race");
  assert.equal(info.status, "running");
  assert.equal(info.glyph, "working");
});

test("tabInfo falls back to New session for an untitled or just-created main session tab", () => {
  const info = tabInfo(sessionTab("ses_unknown"), {
    state: stateWithSession({ title: "" }),
    projectName: "Atlas",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.equal(info.label, "New session");
  assert.equal(info.title, "Atlas: New session");
});

test("tabInfo leaves browser page titles untruncated so Tab CSS handles one clean ellipsis", () => {
  const info = tabInfo(browserTab("default"), {
    state: emptyProjectState(),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
    browser: () => ({ url: "http://localhost:5173/", title: "Atlas Console — Local Preview", pins: 0 }),
  });
  assert.equal(info.label, "Atlas Console — Local Preview");
  assert.equal(info.detail, "localhost:5173");
  assert.equal(info.name, "Atlas Console — Local Preview — http://localhost:5173/");
});

test("tabInfo formats singleton and multi-instance terminal tabs with shell and folder metadata", () => {
  const singleton = tabInfo(toolTab("terminal"), {
    state: emptyProjectState(),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
    terminal: () => ({ shell: "zsh", folder: "atlas-api", title: "" }),
  });
  assert.equal(singleton.label, "zsh");
  assert.equal(singleton.detail, "atlas-api");
  assert.equal(singleton.icon, GLYPH.terminal);
  assert.equal(singleton.glyph, null);

  const extra = tabInfo(terminalTab("t2"), {
    state: emptyProjectState(),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
    terminal: () => ({ shell: "", folder: "atlas-web", title: "" }),
  });
  assert.equal(extra.label, "Terminal");
  assert.equal(extra.detail, "atlas-web");
  assert.equal(extra.icon, GLYPH.terminal);
  assert.equal(extra.glyph, null);

  const second = tabInfo(terminalTab("t3"), {
    state: emptyProjectState(),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
    terminal: () => ({ shell: "zsh", folder: "proj", title: "", ordinal: 2 }),
  });
  assert.equal(second.label, "zsh");
  assert.equal(second.detail, "proj 2");
  assert.equal(second.name, "zsh · proj 2");
  assert.equal(second.title, "Terminal: zsh · proj 2");
});

test("conversationLabel drops the project prefix while the tabs belong to one project (decision F2)", () => {
  assert.deepEqual(conversationLabel("Atlas API", "Fix the flaky test", 1), { label: "Fix the flaky test" });
  assert.deepEqual(conversationLabel("Atlas API", "Fix the flaky test", 2), { label: "Atlas API", detail: "Fix the flaky test" });
  assert.deepEqual(conversationLabel("Atlas API", "", 1), { label: "Atlas API" });
  assert.deepEqual(conversationLabel("Atlas API", "Atlas API", 2), { label: "Atlas API" });
});

test("conversationLabel and session tabs leave long topics untruncated so Tab CSS never draws double ellipses", () => {
  const longTopic = "Run the API tests and lint, then raise the HTTP retry limit to 5 and log each retry.";
  const ellipsizedTopic = "Run the API tests and lint, then raise the HTTP retry limit to 5 and log each…";
  assert.deepEqual(conversationLabel("Atlas API", longTopic, 1), { label: longTopic });
  assert.deepEqual(conversationLabel("Atlas API", longTopic, 2), { label: "Atlas API", detail: longTopic });
  assert.deepEqual(conversationLabel("Atlas API", ellipsizedTopic, 1), { label: ellipsizedTopic });
  assert.equal(conversationLabel("Atlas API", longTopic, 1).label.includes("…"), false);
  assert.equal(conversationLabel("Atlas API", ellipsizedTopic, 1).label.split("…").length - 1, 1);

  const chatInfo = tabInfo(CHAT, {
    state: stateWithSession({ title: longTopic }),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    chatSessionId: "ses_2",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.equal(chatInfo.label, longTopic);

  const mainSession = tabInfo(sessionTab("ses_2"), {
    state: stateWithSession({ title: ellipsizedTopic }),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.equal(mainSession.label, ellipsizedTopic);
  assert.equal(mainSession.label.split("…").length - 1, 1);

  const agentSession = tabInfo(sessionTab("ses_2"), {
    state: stateWithSession({ kind: "agent", title: longTopic }),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.equal(agentSession.label, longTopic);

  const file = tabInfo(fileTab(fileKey("atlas-api", "src/components/very-long-component-name.test.ts")), {
    state: emptyProjectState(),
    projectName: "Atlas API",
    orchestratorId: "agt_1",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.ok(file.label.length <= 22);
  assert.ok(file.label.includes("…"));
  assert.ok(file.label.endsWith(".test.ts"));
});

test("the chat tab is named by its topic, the tooltip and name keep the project", () => {
  const info = tabInfo(CHAT, {
    state: stateWithSession({ title: "Fix upload race" }),
    projectName: "Atlas",
    orchestratorId: "agt_1",
    chatSessionId: "ses_2",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  });
  assert.equal(info.label, "Fix upload race");
  assert.equal(info.detail, undefined);
  assert.equal(info.name, "Atlas / Fix upload race");
  assert.match(info.title, /^Atlas: /);
});

test("an agent tab is the agent's label, its task in the tooltip (decision F4)", () => {
  const state = emptyProjectState();
  const a1 = {
    id: "a1",
    project_id: "p",
    parent_id: "root",
    depth: 1,
    role: "Dependency auditor",
    title: "Breaking changes 0.76 → 0.80",
    task: "List the breaking changes",
    model: "m",
    tier: null,
    status: "running",
    result: null,
    error: null,
    spawn_tool_use_id: null,
    input_tokens: 0,
    output_tokens: 0,
    created_at: "2026-11-10T10:00:00Z",
    started_at: null,
    finished_at: null,
  } as const;
  const ctx = { state: { ...state, agents: { a1 } }, orchestratorId: "root", file: () => undefined, comments: () => 0, runStatus: () => null };
  const info = tabInfo(agentTab("a1"), ctx);
  assert.equal(info.label, "Dependency auditor");
  assert.equal(info.title, "Dependency auditor: Breaking changes 0.76 → 0.80");
  assert.equal(tabInfo(agentTab("gone"), ctx).label, "Agent");
});

test("a plan tab shows its title, icon and pending glyph", () => {
  const base = { state: emptyProjectState(), orchestratorId: "root", file: () => undefined, comments: () => 0, runStatus: () => null };
  const pending = tabInfo(planTab("pln_1"), {
    ...base,
    plan: () => ({
      title: "Plan: Add fallback method",
      plan: { status: "pending" },
    }),
  });
  assert.equal(pending.label, "Plan: Add fallback method");
  assert.equal(pending.icon, GLYPH.plan);
  assert.equal(pending.glyph, "needs");

  const approved = tabInfo(planTab("pln_1"), {
    ...base,
    plan: () => ({
      title: "Plan: Add fallback method",
      plan: { status: "approved" },
    }),
  });
  assert.equal(approved.glyph, null);
  assert.equal(approved.title, "Plan: Add fallback method (approved)");

  const fallback = tabInfo(planTab("pln_unknown"), base);
  assert.equal(fallback.label, "Plan");
  assert.equal(fallback.glyph, null);
});

test("the Plans tool tab shows its label, plan icon, and pending glyph when a plan awaits approval", () => {
  const base = { state: emptyProjectState(), orchestratorId: "root", file: () => undefined, comments: () => 0, runStatus: () => null };
  const idle = tabInfo(toolTab("plans"), base);
  assert.equal(idle.label, "Plans");
  assert.equal(idle.icon, GLYPH.plan);
  assert.equal(idle.glyph, null);

  const pending = tabInfo(toolTab("plans"), { ...base, hasPendingPlan: true });
  assert.equal(pending.label, "Plans");
  assert.equal(pending.icon, GLYPH.plan);
  assert.equal(pending.glyph, "needs");
});

test("tabInfo uses sessionById Map for queued chat and agent session tabs identically to linear lookup", () => {
  const state = withSessions(emptyProjectState(), [
    {
      id: "ses_q",
      kind: "main",
      title: "Queued work",
      state: "queued",
      model: "",
      started_at: "2026-11-16T00:00:00Z",
      last_activity_at: "2026-11-16T00:00:00Z",
      exchanges: 1,
      children: 0,
      current: true,
      default: true,
      archived: false,
      root_agent_id: "agt_q",
      can_message: true,
    },
    {
      id: "ses_ag",
      kind: "agent",
      title: "Subagent session",
      state: "working",
      model: "",
      started_at: "2026-11-16T00:00:00Z",
      last_activity_at: "2026-11-16T00:00:00Z",
      exchanges: 1,
      children: 0,
      current: false,
      default: false,
      archived: false,
      root_agent_id: "agt_sub",
      can_message: false,
    },
  ]);
  const sessionById = new Map(state.sessions.list.map((s) => [s.id, s]));
  const base = {
    state,
    projectName: "Atlas",
    orchestratorId: "agt_q",
    chatSessionId: "ses_q",
    file: () => undefined,
    comments: () => 0,
    runStatus: () => null,
  };
  assert.deepEqual(tabInfo(CHAT, { ...base, sessionById }), tabInfo(CHAT, base));
  assert.deepEqual(tabInfo(sessionTab("ses_ag"), { ...base, sessionById }), tabInfo(sessionTab("ses_ag"), base));
  assert.equal(tabInfo(CHAT, { ...base, sessionById }).glyph, "queued");
  assert.equal(tabInfo(sessionTab("ses_ag"), { ...base, sessionById }).glyph, "working");
});

test("tabInfo resolves plugin dock panel metadata and falls back to viewId when unloaded", () => {
  const base = { state: emptyProjectState(), orchestratorId: "root", file: () => undefined, comments: () => 0, runStatus: () => null };
  const loaded = tabInfo(pluginTab("octo.turn-auditor", "inspector"), {
    ...base,
    plugin: (pluginId, viewId) => (pluginId === "octo.turn-auditor" && viewId === "inspector" ? { title: "Turn Auditor" } : undefined),
  });
  assert.equal(loaded.label, "Turn Auditor");
  assert.equal(loaded.name, "Turn Auditor");
  assert.equal(loaded.title, "Turn Auditor (octo.turn-auditor)");
  assert.equal(loaded.icon, GLYPH.plugin);
  assert.equal(loaded.glyph, null);

  const unloaded = tabInfo(pluginTab("octo.turn-auditor", "inspector"), base);
  assert.equal(unloaded.label, "inspector");
  assert.equal(unloaded.title, "inspector (octo.turn-auditor)");
  assert.equal(unloaded.icon, GLYPH.plugin);
});

test("D10: session tabs and the chat tab show the sidebar's glyph: needs, failed, working, queued", () => {
  const cases = [
    [{ state: "waiting" }, "needs"],
    [{ state: "idle", needs_you: true }, "needs"],
    [{ state: "failed" }, "failed"],
    [{ state: "working" }, "working"],
    [{ state: "queued" }, "queued"],
    [{ state: "stopped" }, "stopped"],
    [{ state: "idle" }, null],
  ] as const;
  for (const [over, glyph] of cases) {
    const ctx = { state: stateWithSession(over), orchestratorId: "agt_1", file: () => undefined, comments: () => 0, runStatus: () => null };
    assert.equal(tabInfo(sessionTab("ses_2"), ctx).glyph, glyph, `session tab: ${over.state}`);
    assert.equal(tabInfo(CHAT, { ...ctx, chatSessionId: "ses_2" }).glyph, glyph, `chat tab: ${over.state}`);
  }
});

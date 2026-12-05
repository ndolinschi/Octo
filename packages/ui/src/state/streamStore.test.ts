import { emptyProjectState, type Agent, type Message } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createStreamStore,
  StreamStoreProvider,
  useAgentActiveTools,
  useAgentActivity,
  useAgentHasStreaming,
  useAgentHasThinking,
  useAgentStreaming,
  useAgentThinking,
  useSidePending,
  useStreamStore,
} from "./streamStore";

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  project_id: "p",
  parent_id: null,
  depth: 0,
  role: "orchestrator",
  title: id,
  task: "",
  model: "m",
  tier: null,
  status: "running",
  result: null,
  error: null,
  spawn_tool_use_id: null,
  input_tokens: 0,
  output_tokens: 0,
  created_at: "2026-12-05T10:00:00Z",
  started_at: "2026-12-05T10:00:00Z",
  finished_at: null,
  ...over,
});

const message = (id: number, role: "user" | "assistant" = "assistant", agent_id = "a"): Message => ({
  id,
  agent_id,
  role,
  content: [{ type: "text", text: `m${id}` }],
  created_at: "2026-12-05T10:00:00Z",
});

test("streamStore isolates notifications per agent and channel", () => {
  const store = createStreamStore();
  let streamA = 0;
  let streamB = 0;
  let hasA = 0;
  let thinkA = 0;
  let actA = 0;
  let sideCalls = 0;

  store.subscribeStreaming("a", () => (streamA += 1));
  store.subscribeStreaming("b", () => (streamB += 1));
  store.subscribeHasStreaming("a", () => (hasA += 1));
  store.subscribeThinking("a", () => (thinkA += 1));
  store.subscribeActivity("a", () => (actA += 1));
  store.subscribeSidePending(() => (sideCalls += 1));

  store.applyBatch([
    { type: "message.delta", seq: 1, agent_id: "a", text: "Hello" },
    { type: "message.delta", seq: 2, agent_id: "a", text: " world" },
  ]);
  assert.equal(store.getStreaming("a"), "Hello world");
  assert.equal(store.hasStreaming("a"), true);
  assert.equal(streamA, 1);
  assert.equal(hasA, 1);
  assert.equal(streamB, 0);
  assert.equal(thinkA, 0);
  assert.equal(actA, 0);
  assert.equal(sideCalls, 0);

  // Subsequent non-empty deltas notify streaming, NOT hasStreaming.
  store.applyBatch([{ type: "message.delta", seq: 3, agent_id: "a", text: "!" }]);
  assert.equal(store.getStreaming("a"), "Hello world!");
  assert.equal(streamA, 2);
  assert.equal(hasA, 1);

  // User message does not clear assistant stream; assistant message does.
  store.syncEvent({ type: "message.created", seq: 4, message: message(1, "user", "a") });
  assert.equal(store.getStreaming("a"), "Hello world!");
  assert.equal(hasA, 1);

  store.syncEvent({ type: "message.created", seq: 5, message: message(2, "assistant", "a") });
  assert.equal(store.getStreaming("a"), "");
  assert.equal(store.hasStreaming("a"), false);
  assert.equal(streamA, 3);
  assert.equal(hasA, 2);
});

test("streamStore coalesces thinking, activity, and activeTools updates", () => {
  const store = createStreamStore();
  let thinkCount = 0;
  let hasThinkCount = 0;
  let actCount = 0;
  let toolCount = 0;

  store.subscribeThinking("a", () => (thinkCount += 1));
  store.subscribeHasThinking("a", () => (hasThinkCount += 1));
  store.subscribeActivity("a", () => (actCount += 1));
  store.subscribeActiveTools("a", () => (toolCount += 1));

  store.syncEvent({ type: "tool.started", seq: 1, agent_id: "a", tool_use_id: "t1", name: "bash", started_at: "t0" });
  assert.equal(toolCount, 1);
  assert.deepEqual(store.getActiveTools("a"), { t1: { name: "bash", started_at: "t0" } });

  store.applyBatch([
    { type: "message.thinking_delta", seq: 2, agent_id: "a", text: "one " },
    { type: "message.thinking_delta", seq: 3, agent_id: "a", text: "two" },
    { type: "agent.activity", seq: 4, agent_id: "a", kind: "tool", label: "Running" },
    { type: "agent.activity", seq: 5, agent_id: "a", kind: "tool", label: "Running" },
    { type: "tool.updated", seq: 6, agent_id: "a", tool_use_id: "t1", status: "in_progress", summary: "ok" },
    { type: "tool.updated", seq: 7, agent_id: "a", tool_use_id: "unknown", status: "x" },
  ]);

  assert.equal(thinkCount, 1);
  assert.equal(hasThinkCount, 1);
  assert.equal(store.getThinking("a"), "one two");
  assert.equal(actCount, 1);
  assert.deepEqual(store.getActivity("a"), { kind: "tool", label: "Running" });
  assert.equal(toolCount, 2);
  assert.deepEqual(store.getActiveTools("a")?.t1, { name: "bash", started_at: "t0", status: "in_progress", summary: "ok" });

  // Duplicate identical activity does not re-notify.
  store.applyBatch([{ type: "agent.activity", seq: 8, agent_id: "a", kind: "tool", label: "Running" }]);
  assert.equal(actCount, 1);

  store.syncEvent({ type: "tool.finished", seq: 9, agent_id: "a", tool_use_id: "t1", is_error: false });
  assert.equal(toolCount, 3);
  assert.equal(store.getActiveTools("a"), undefined);
});

test("streamStore clears scoped session on turn.finished, session deletion, rewound, settle, and side lifecycle", () => {
  const store = createStreamStore();
  store.syncEvent({ type: "agent.created", seq: 1, agent: agent("ra", { session_id: "A" }) });
  store.syncEvent({ type: "agent.created", seq: 2, agent: agent("sub_a", { parent_id: "ra" }) });
  store.syncEvent({ type: "agent.created", seq: 3, agent: agent("rb", { session_id: "B" }) });

  store.applyBatch([
    { type: "message.delta", seq: 4, agent_id: "ra", text: "a1" },
    { type: "message.delta", seq: 5, agent_id: "sub_a", text: "a2" },
    { type: "message.delta", seq: 6, agent_id: "rb", text: "b1" },
    { type: "message.thinking_delta", seq: 7, agent_id: "sub_a", text: "t" },
  ]);

  store.syncEvent({ type: "turn.finished", seq: 8, status: "completed", error: null, session_id: "A", agent_id: "ra" });
  assert.equal(store.getStreaming("ra"), "");
  assert.equal(store.getStreaming("sub_a"), "");
  assert.equal(store.getThinking("sub_a"), "");
  assert.equal(store.getStreaming("rb"), "b1");

  // Settle drops non-running agents and preserves running ones.
  store.syncEvent({ type: "agent.updated", seq: 9, agent: agent("rb", { session_id: "B", status: "completed" }) });
  store.settle();
  assert.equal(store.getStreaming("rb"), "");

  // Side pending lifecycle.
  store.onSideAsked("s1");
  assert.deepEqual(store.getSidePending(), { side_id: "s1", text: "" });
  store.applyBatch([
    { type: "side.thinking", seq: 10, side_id: "s1", text: "hmm" },
    { type: "side.activity", seq: 11, side_id: "s1", kind: "tool", label: "Reading", tool_use_id: "st1" },
    { type: "side.delta", seq: 12, side_id: "s1", text: "ans" },
  ]);
  assert.deepEqual(store.getSidePending(), {
    side_id: "s1",
    text: "ans",
    thinking: "hmm",
    activity: { kind: "tool", label: "Reading", tool_use_id: "st1" },
  });
  // Unrelated side_id error leaves s1 intact.
  store.syncEvent({ type: "side.error", seq: 13, side_id: "other", error: "fail" });
  assert.equal(store.getSidePending()?.side_id, "s1");
  store.syncEvent({ type: "side.done", seq: 14, side_id: "s1", message: { id: 1, side_id: "s1", role: "assistant", text: "ans", created_at: "t" } });
  assert.equal(store.getSidePending(), null);

  // Rewound and snapshot hydration round-trip.
  store.applyBatch([{ type: "message.delta", seq: 15, agent_id: "ra", text: "wip" }]);
  const snap = store.mergeIntoState(emptyProjectState());
  assert.equal(snap.streaming.ra, "wip");
  const hydrated = createStreamStore(snap);
  assert.equal(hydrated.getStreaming("ra"), "wip");
  hydrated.onRewound("ra");
  assert.equal(hydrated.getStreaming("ra"), "");

  // Deleted session evicts its agents.
  const delStore = createStreamStore();
  delStore.syncEvent({ type: "agent.created", seq: 1, agent: agent("x", { session_id: "S1" }) });
  delStore.applyBatch([{ type: "message.delta", seq: 2, agent_id: "x", text: "live" }]);
  delStore.syncEvent({ type: "session.updated", seq: 3, session_id: "S1", deleted: true });
  assert.equal(delStore.getStreaming("x"), "");
});

test("streamStore React hooks render with StreamStoreProvider and standalone fallback", () => {
  const store = createStreamStore();
  store.syncEvent({ type: "tool.started", seq: 1, agent_id: "a", tool_use_id: "t1", name: "read" });
  store.onSideAsked("sid1");
  store.applyBatch([
    { type: "message.delta", seq: 2, agent_id: "a", text: "hi" },
    { type: "message.thinking_delta", seq: 3, agent_id: "a", text: "think" },
    { type: "agent.activity", seq: 4, agent_id: "a", kind: "text", label: "Writing" },
    { type: "side.delta", seq: 5, side_id: "sid1", text: "side" },
  ]);

  const Probe = () => {
    const s = useAgentStreaming("a");
    const hs = useAgentHasStreaming("a");
    const th = useAgentThinking("a");
    const hth = useAgentHasThinking("a");
    const act = useAgentActivity("a");
    const tools = useAgentActiveTools("a");
    const side = useSidePending();
    const raw = useStreamStore();
    return createElement(
      "div",
      null,
      `${s}|${hs}|${th}|${hth}|${act?.label ?? ""}|${Object.keys(tools ?? {}).join(",")}|${side?.text ?? ""}|${raw.hasStreaming("a")}`,
    );
  };

  assert.equal(
    renderToStaticMarkup(createElement(StreamStoreProvider, { value: store }, createElement(Probe))),
    "<div>hi|true|think|true|Writing|t1|side|true</div>",
  );
  assert.equal(renderToStaticMarkup(createElement(Probe)), "<div>|false||false||||false</div>");
});

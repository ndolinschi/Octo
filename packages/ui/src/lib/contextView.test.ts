import assert from "node:assert/strict";
import test from "node:test";
import type { ContextOverview } from "@octo/agent-client";
import {
  cacheLine,
  canCompactContext,
  contextFallbackNote,
  contextHeadline,
  contextMeterRows,
  contextRingView,
  contextSourceNote,
  contextView,
  formatContextTokens,
  lastTurnView,
  percentShares,
} from "./contextView";

const harness: ContextOverview = {
  window: 200_000,
  used: 82_000,
  reserved: 8_000,
  source: "harness",
  compacted_turns_ago: 2,
  categories: [
    { id: "tools", label: "Tool definitions", tokens: 9_300 },
    { id: "tool_results", label: "Tool results", tokens: 29_800 },
    { id: "messages", label: "Conversation", tokens: 21_400 },
    { id: "empty", label: "Nothing", tokens: 0 },
  ],
  last_request: { input: 64_000, cached: 49_600, output: 3_100 },
};

test("percentShares add up to exactly 100", () => {
  for (const v of [
    [1, 1, 1],
    [33, 33, 34],
    [5, 3, 2],
    [1, 0, 0],
    [7, 11, 13, 17, 19],
  ])
    assert.equal(
      percentShares(v).reduce((n, x) => n + x, 0),
      100,
    );
  assert.deepEqual(percentShares([0, 0]), [0, 0]);
});

test("contextView: categories largest first, then reserved and free; shares sum to 100; zero categories dropped", () => {
  const v = contextView(harness);
  assert.deepEqual(
    v.rows.map((r) => r.id),
    ["tool_results", "messages", "tools", "reserved", "free"],
  );
  assert.equal(
    v.rows.reduce((n, r) => n + r.percent, 0),
    100,
  );
  assert.equal(v.free, 200_000 - 82_000 - 8_000);
  assert.equal(v.usedPercent, 41);
  assert.equal(v.compacted, "History compacted 2 requests ago");
});

test("the ≈ rule: estimates by the harness are marked, what an agent reports is not", () => {
  assert.equal(contextHeadline(contextView(harness)), "≈41% of 200k used · ≈110k free");
  assert.equal(contextHeadline(contextView({ ...harness, estimated: false })), "41% of 200k used · 110k free");
  const agent = contextView({ window: 200_000, used: 61_000, source: "agent", categories: [] });
  assert.equal(agent.source, "agent");
  assert.deepEqual(agent.rows, []);
  assert.equal(contextHeadline(agent), "61k of 200k used (reported by the agent)");
  assert.equal(agent.approx, false);
});

test("contextView: an agent report with categories keeps them largest first plus Free, summing to 100", () => {
  const agent = contextView({
    window: 200_000,
    used: 100_000,
    source: "agent",
    categories: [
      { id: "system", label: "Briefing", tokens: 4_000 },
      { id: "mcp_tools", label: "MCP tools", tokens: 6_000 },
      { id: "agent", label: "Inside the agent — not itemised by GitHub Copilot", tokens: 90_000 },
      { id: "empty", label: "Nothing", tokens: 0 },
    ],
  });
  assert.equal(agent.source, "agent");
  assert.equal(agent.approx, false);
  assert.equal(agent.usedPercent, 50);
  assert.equal(agent.free, 100_000);
  assert.deepEqual(
    agent.rows.map((r) => r.id),
    ["agent", "mcp_tools", "system", "free"],
  );
  assert.equal(
    agent.rows.reduce((n, r) => n + r.percent, 0),
    100,
  );
});

test("contextView: an agent report without a window omits Free and normalizes category shares to 100", () => {
  const agent = contextView({
    window: 0,
    used: 50_000,
    source: "agent",
    categories: [
      { id: "system", label: "Briefing", tokens: 10_000 },
      { id: "agent", label: "Inside the agent", tokens: 40_000 },
    ],
  });
  assert.equal(agent.window, null);
  assert.equal(agent.free, null);
  assert.equal(agent.usedPercent, null);
  assert.deepEqual(
    agent.rows.map((r) => [r.id, r.percent]),
    [
      ["agent", 80],
      ["system", 20],
    ],
  );
  assert.equal(contextHeadline(agent), "50k used (reported by the agent)");
});

test("the older breakdown is read too; without the endpoint the last turn gives a headline only", () => {
  const old = contextView({
    agent_id: "a",
    model: "m",
    window_tokens: 1000,
    used_tokens: 500,
    estimated: true,
    parts: [
      { key: "messages", tokens: 300 },
      { key: "system", tokens: 200 },
    ],
  });
  assert.deepEqual(
    old.rows.map((r) => r.label),
    ["Messages", "Instructions", "Free"],
  );
  assert.equal(
    old.rows.reduce((n, r) => n + r.percent, 0),
    100,
  );
  const last = lastTurnView(61_000, 200_000);
  assert.ok(last.fromLastTurn && last.rows.length === 0);
  assert.equal(contextHeadline(last), "≈31% of 200k used · ≈139k free");
});

test("cacheLine: cached share of the last request's input", () => {
  assert.equal(cacheLine(contextView(harness)), "Last request: 64k read (78% from cache), 3.1k written");
  assert.equal(cacheLine(contextView({ window: 200_000, used: 1, source: "harness", categories: [] })), null);
});

test("contextRingView: thresholds, min arc, clamping, and label formatting", () => {
  assert.equal(contextRingView(null, 200_000), null);
  assert.equal(contextRingView(0, 200_000), null);
  assert.equal(contextRingView(1000, 0), null);

  const low = contextRingView(1_000, 200_000);
  assert.ok(low);
  assert.equal(low.percent, 1);
  assert.equal(low.arcShare, 0.04);
  assert.equal(low.showPercent, false);
  assert.equal(low.warn, false);
  assert.equal(low.label, "Context: 1% full (1k of 200k)");

  const mid = contextRingView(100_000, 200_000);
  assert.ok(mid);
  assert.equal(mid.showPercent, false);
  assert.equal(mid.warn, false);

  const overHalf = contextRingView(120_000, 200_000);
  assert.ok(overHalf);
  assert.equal(overHalf.percent, 60);
  assert.equal(overHalf.showPercent, true);
  assert.equal(overHalf.warn, false);

  const warn = contextRingView(160_000, 200_000);
  assert.ok(warn);
  assert.equal(warn.percent, 80);
  assert.equal(warn.showPercent, true);
  assert.equal(warn.warn, true);

  const overflow = contextRingView(250_000, 200_000);
  assert.ok(overflow);
  assert.equal(overflow.share, 1);
  assert.equal(overflow.percent, 100);
  assert.equal(overflow.warn, true);
});

test("popover helpers: source/fallback notes, compaction eligibility, token formatting, and meter rows", () => {
  const hv = contextView(harness);
  const av = contextView({ window: 200_000, used: 61_000, source: "agent", categories: [] });
  const lv = lastTurnView(61_000, 200_000);

  assert.equal(contextSourceNote(hv), null);
  assert.equal(contextSourceNote(av), "This agent keeps its own context; the numbers come from it.");
  assert.equal(contextFallbackNote(hv), null);
  assert.equal(contextFallbackNote(lv), "From the last reply.");
  assert.equal(canCompactContext(hv), true);
  assert.equal(canCompactContext(av), false);
  assert.equal(formatContextTokens(3_100, true), "≈3.1k");
  assert.equal(formatContextTokens(29_800, false), "30k");
  assert.deepEqual(
    contextMeterRows(hv).map((r) => r.id),
    ["tool_results", "messages", "tools", "reserved"],
  );
});

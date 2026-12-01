import assert from "node:assert/strict";
import test from "node:test";
import { ROUTINE_EVENT_TYPES, isRoutineEventType, routineEventFilter, routineEventSummary } from "./routineEvents";

test("routine events list exactly the event types the harness raises", () => {
  assert.deepEqual(
    ROUTINE_EVENT_TYPES.map((e) => e.id),
    ["bot.turn_finished", "handoff.created", "handoff.completed"],
  );
  assert.equal(isRoutineEventType("pr.opened"), false);
});

test("routineEventFilter builds an event_filter with the event type and the bot attribute", () => {
  assert.deepEqual(routineEventFilter("bot.turn_finished", ""), { event_type: "bot.turn_finished" });
  assert.deepEqual(routineEventFilter("bot.turn_finished", " alpha "), { event_type: "bot.turn_finished", bot: "alpha" });
  assert.deepEqual(routineEventFilter("handoff.created", "hub"), { event_type: "handoff.created", from_bot: "hub" });
  assert.deepEqual(routineEventFilter("handoff.completed", "qa"), { event_type: "handoff.completed", to_bot: "qa" });
});

test("routineEventSummary describes a filter", () => {
  assert.equal(routineEventSummary({ event_type: "handoff.completed", to_bot: "qa" }), "A handoff was completed (qa)");
  assert.equal(routineEventSummary({ event_type: "bot.turn_finished" }), "A bot finished a turn");
  assert.equal(routineEventSummary(undefined), "Event");
});

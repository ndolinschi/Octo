/**
 * Event types the harness raises for event routines (`apps/harness/internal/bots/routine_events.go`).
 * An event routine's `event_filter` names one in `event_type`; the bot filter matches one attribute by slug.
 */
export type BotRoutineEventType = "bot.turn_finished" | "handoff.created" | "handoff.completed";

export const ROUTINE_EVENT_TYPES: readonly { id: BotRoutineEventType; label: string; botLabel: string }[] = [
  { id: "bot.turn_finished", label: "A bot finished a turn", botLabel: "Bot" },
  { id: "handoff.created", label: "A handoff was delegated", botLabel: "Delegated by" },
  { id: "handoff.completed", label: "A handoff was completed", botLabel: "Completed by" },
];

/** The attribute the bot filter of each event type matches. */
const BOT_ATTR: Record<BotRoutineEventType, string> = {
  "bot.turn_finished": "bot",
  "handoff.created": "from_bot",
  "handoff.completed": "to_bot",
};

export function isRoutineEventType(v: string): v is BotRoutineEventType {
  return v in BOT_ATTR;
}

/** The `event_filter` of a new event routine: the event type and, when a bot is chosen, its slug. */
export function routineEventFilter(eventType: BotRoutineEventType, botSlug: string): Record<string, string> {
  const filter: Record<string, string> = { event_type: eventType };
  const slug = botSlug.trim();
  if (slug) filter[BOT_ATTR[eventType]] = slug;
  return filter;
}

/** One-line summary of an event routine's filter, for the routine list. */
export function routineEventSummary(filter: Record<string, string> | undefined): string {
  const type = filter?.event_type ?? "";
  if (!isRoutineEventType(type)) return "Event";
  const def = ROUTINE_EVENT_TYPES.find((e) => e.id === type);
  const bot = filter?.[BOT_ATTR[type]];
  return bot ? `${def?.label ?? type} (${bot})` : (def?.label ?? type);
}

import type {
  BotRoutine,
  BotRoutineNotifyOn,
  BotRoutineRunStatus,
  BotRoutineTriggerKind,
  BotRoutineTriggerSource,
  BotUnattendedPolicy,
} from "@octo/agent-client";

/** Shared labels, options, schedule presets, and helpers for Bot and Routine surfaces. */

export type BotChoiceOption<T extends string> = {
  value: T;
  label: string;
  description: string;
};

export type BotSegmentOption<T extends string> = {
  id: T;
  label: string;
  title?: string;
};

export const UNATTENDED_POLICY_LABEL: Record<BotUnattendedPolicy, string> = {
  draft_only: "Draft only",
  supervised: "Ask before edits",
  autopilot: "Autopilot",
};

export const UNATTENDED_POLICY_DETAIL: Record<BotUnattendedPolicy, string> = {
  draft_only: "Draft changes and ask before writing.",
  supervised: "Pause with an approval card for edits or side effects.",
  autopilot: "Let the Autopilot judge evaluate routine steps.",
};

export const UNATTENDED_POLICY_OPTIONS: readonly BotChoiceOption<BotUnattendedPolicy>[] = [
  { value: "draft_only", label: UNATTENDED_POLICY_LABEL.draft_only, description: UNATTENDED_POLICY_DETAIL.draft_only },
  { value: "supervised", label: UNATTENDED_POLICY_LABEL.supervised, description: UNATTENDED_POLICY_DETAIL.supervised },
  { value: "autopilot", label: UNATTENDED_POLICY_LABEL.autopilot, description: UNATTENDED_POLICY_DETAIL.autopilot },
];

export const UNATTENDED_POLICY_SEGMENTS: readonly BotSegmentOption<BotUnattendedPolicy>[] = UNATTENDED_POLICY_OPTIONS.map((opt) => ({
  id: opt.value,
  label: opt.label,
  title: opt.description,
}));

export function isUnattendedPolicy(value: string): value is BotUnattendedPolicy {
  return value === "draft_only" || value === "supervised" || value === "autopilot";
}

export const TRIGGER_KIND_LABEL: Record<BotRoutineTriggerKind, string> = {
  cron: "Schedule",
  webhook: "Webhook",
  event: "Event",
};

export const TRIGGER_KIND_SEGMENTS: readonly BotSegmentOption<BotRoutineTriggerKind>[] = [
  { id: "cron", label: TRIGGER_KIND_LABEL.cron },
  { id: "webhook", label: TRIGGER_KIND_LABEL.webhook },
  { id: "event", label: TRIGGER_KIND_LABEL.event },
];

export const ROUTINE_TRIGGER_SOURCE_LABEL: Record<BotRoutineTriggerSource, string> = {
  schedule: "Schedule",
  webhook: "Webhook",
  event: "Event",
  manual_test: "Manual test",
};

export const ROUTINE_RUN_STATUS_LABEL: Record<BotRoutineRunStatus, string> = {
  succeeded: "Succeeded",
  failed: "Failed",
  running: "Running",
  queued: "Queued",
  skipped_rate_limit: "Rate limited",
};

/**
 * Matches the `BotRoutineNotifyOn` enum accepted by the harness (`changes_only` | `always`).
 * Kept as a single source of truth so Routine detail, forms, and lists share the same copy.
 */
export const NOTIFY_ON_LABEL: Record<BotRoutineNotifyOn, string> = {
  changes_only: "Changes only",
  always: "Always",
};

export const NOTIFY_ON_DETAIL: Record<BotRoutineNotifyOn, string> = {
  changes_only: "Notify only when something changed or needs attention.",
  always: "Notify after every completed run.",
};

export const NOTIFY_ON_OPTIONS: readonly BotChoiceOption<BotRoutineNotifyOn>[] = [
  { value: "changes_only", label: NOTIFY_ON_LABEL.changes_only, description: NOTIFY_ON_DETAIL.changes_only },
  { value: "always", label: NOTIFY_ON_LABEL.always, description: NOTIFY_ON_DETAIL.always },
];

export const NOTIFY_ON_SEGMENTS: readonly BotSegmentOption<BotRoutineNotifyOn>[] = NOTIFY_ON_OPTIONS.map((opt) => ({
  id: opt.value,
  label: opt.label,
  title: opt.description,
}));

export function isRoutineNotifyOn(value: string): value is BotRoutineNotifyOn {
  return value === "always" || value === "changes_only";
}

export type SchedulePresetId = "hourly" | "daily_9" | "weekdays_9" | "weekly_mon_9" | "custom";

export type SchedulePreset = {
  id: SchedulePresetId;
  label: string;
  cron: string;
  description: string;
};

export const SCHEDULE_PRESETS: readonly SchedulePreset[] = [
  { id: "hourly", label: "Every hour", cron: "0 * * * *", description: "Runs at the top of every hour." },
  { id: "daily_9", label: "Daily at 9:00", cron: "0 9 * * *", description: "Runs every day at 9:00." },
  { id: "weekdays_9", label: "Weekdays at 9:00", cron: "0 9 * * 1-5", description: "Runs Monday through Friday at 9:00." },
  { id: "weekly_mon_9", label: "Weekly (Mon 9:00)", cron: "0 9 * * 1", description: "Runs every Monday at 9:00." },
  { id: "custom", label: "Custom cron", cron: "", description: "Enter a 5-field cron expression." },
];

export const SCHEDULE_PRESET_OPTIONS: readonly { value: SchedulePresetId; label: string; description: string }[] = SCHEDULE_PRESETS.map((p) => ({
  value: p.id,
  label: p.label,
  description: p.description,
}));

export function isSchedulePresetId(value: string): value is SchedulePresetId {
  return SCHEDULE_PRESETS.some((p) => p.id === value);
}

function normalizeCron(expr: string): string {
  return expr.trim().replace(/\s+/g, " ");
}

export function matchSchedulePreset(cronExpr: string): SchedulePresetId {
  const normalized = normalizeCron(cronExpr);
  for (const preset of SCHEDULE_PRESETS) {
    if (preset.cron && preset.cron === normalized) return preset.id;
  }
  return "custom";
}

export function cronForSchedulePreset(presetId: SchedulePresetId): string | null {
  const preset = SCHEDULE_PRESETS.find((p) => p.id === presetId);
  return preset?.cron ? preset.cron : null;
}

const WEEKDAY_SHORT: Record<number, string> = {
  0: "Sun",
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

function parseIntInRange(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function formatClock(hour: number, minute: number): string {
  return `${hour}:${String(minute).padStart(2, "0")}`;
}

/**
 * Turns common 5-field cron expressions (`min hour dom month dow`) into concise human-readable summaries.
 * Falls back to the normalized cron string for expressions that do not match a common pattern.
 */
export function describeCronExpression(cronExpr: string): string {
  const normalized = normalizeCron(cronExpr);
  if (!normalized) return "Not scheduled";

  for (const preset of SCHEDULE_PRESETS) {
    if (preset.cron && preset.cron === normalized) return preset.label;
  }

  const parts = normalized.split(" ");
  if (parts.length !== 5) return normalized;

  const min = parts[0] ?? "";
  const hour = parts[1] ?? "";
  const dom = parts[2] ?? "";
  const month = parts[3] ?? "";
  const dow = parts[4] ?? "";

  if (dom === "*" && month === "*" && dow === "*") {
    if (min === "*" && hour === "*") return "Every minute";
    const everyMin = /^\*\/(\d+)$/.exec(min);
    if (everyMin && hour === "*") {
      const step = Number(everyMin[1]);
      if (step === 1) return "Every minute";
      if (step > 1 && step <= 59) return `Every ${step} minutes`;
    }
    const minVal = parseIntInRange(min, 0, 59);
    const everyHour = /^\*\/(\d+)$/.exec(hour);
    if (minVal === 0 && everyHour) {
      const step = Number(everyHour[1]);
      if (step === 1) return "Every hour";
      if (step > 1 && step <= 23) return `Every ${step} hours`;
    }
    if (minVal !== null && hour === "*") {
      return minVal === 0 ? "Every hour" : `Hourly at :${String(minVal).padStart(2, "0")}`;
    }
  }

  const minVal = parseIntInRange(min, 0, 59);
  const hourVal = parseIntInRange(hour, 0, 23);
  if (minVal !== null && hourVal !== null && month === "*") {
    const time = formatClock(hourVal, minVal);
    if (dom === "*") {
      if (dow === "*") return `Daily at ${time}`;
      if (dow === "1-5") return `Weekdays at ${time}`;
      if (dow === "0,6" || dow === "6,0" || dow === "6-7" || dow === "0,7") return `Weekends at ${time}`;
      const dowVal = parseIntInRange(dow, 0, 7);
      if (dowVal !== null) {
        const day = WEEKDAY_SHORT[dowVal];
        if (day) return `Weekly (${day} ${time})`;
      }
    } else if (dow === "*") {
      const domVal = parseIntInRange(dom, 1, 31);
      if (domVal !== null) return `Monthly (day ${domVal} at ${time})`;
    }
  }

  return normalized;
}

/** One-line schedule/trigger description shared by the routine list and detail pane. */
export function routineScheduleSummary(routine: Pick<BotRoutine, "trigger_kind" | "schedule_summary" | "cron_expr">, eventSummary?: string): string {
  if (routine.trigger_kind === "event") {
    return eventSummary || routine.schedule_summary || TRIGGER_KIND_LABEL.event;
  }
  if (routine.trigger_kind === "webhook") {
    return routine.schedule_summary || "Webhook trigger";
  }
  return routine.schedule_summary || describeCronExpression(routine.cron_expr);
}

export const COMMON_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Bucharest",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Australia/Sydney",
] as const;

export function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

export type TimezoneSelectOption = {
  value: string;
  label: string;
  group?: string;
};

export function buildTimezoneOptions(currentTimezone: string, localTz: string | null): TimezoneSelectOption[] {
  const seen = new Set<string>();
  const options: TimezoneSelectOption[] = [];
  const add = (tz: string, label?: string, group?: string) => {
    if (!tz || seen.has(tz)) return;
    seen.add(tz);
    options.push({ value: tz, label: label ?? tz, ...(group ? { group } : {}) });
  };
  add("UTC", "UTC", "Recommended");
  if (localTz && localTz !== "UTC") {
    add(localTz, `${localTz} (local)`, "Recommended");
  }
  if (currentTimezone && !seen.has(currentTimezone)) {
    add(currentTimezone, currentTimezone, "Current");
  }
  for (const tz of COMMON_TIMEZONES) {
    add(tz, tz, "Common timezones");
  }
  return options;
}

/** Concise byte-size formatter for bot workspace disk usage and artifacts. */
export function formatBotBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const fixed = value >= 10 || idx === 0 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
  return `${fixed} ${units[idx] ?? "B"}`;
}

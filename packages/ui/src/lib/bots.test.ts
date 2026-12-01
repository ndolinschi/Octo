import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTimezoneOptions,
  cronForSchedulePreset,
  describeCronExpression,
  formatBotBytes,
  isRoutineNotifyOn,
  isSchedulePresetId,
  isUnattendedPolicy,
  matchSchedulePreset,
  NOTIFY_ON_LABEL,
  NOTIFY_ON_OPTIONS,
  routineScheduleSummary,
  SCHEDULE_PRESETS,
  TRIGGER_KIND_LABEL,
  UNATTENDED_POLICY_OPTIONS,
} from "./bots";

test("shared enums and type guards cover unattended policies, triggers, and notifications", () => {
  assert.deepEqual(
    UNATTENDED_POLICY_OPTIONS.map((o) => o.value),
    ["draft_only", "supervised", "autopilot"],
  );
  assert.equal(isUnattendedPolicy("draft_only"), true);
  assert.equal(isUnattendedPolicy("supervised"), true);
  assert.equal(isUnattendedPolicy("autopilot"), true);
  assert.equal(isUnattendedPolicy("other"), false);

  assert.deepEqual(TRIGGER_KIND_LABEL, { cron: "Schedule", webhook: "Webhook", event: "Event" });

  assert.deepEqual(
    NOTIFY_ON_OPTIONS.map((o) => o.value),
    ["changes_only", "always"],
  );
  assert.equal(NOTIFY_ON_LABEL.changes_only, "Changes only");
  assert.equal(NOTIFY_ON_LABEL.always, "Always");
  assert.equal(isRoutineNotifyOn("changes_only"), true);
  assert.equal(isRoutineNotifyOn("always"), true);
  assert.equal(isRoutineNotifyOn("never"), false);
});

test("matchSchedulePreset and cronForSchedulePreset round-trip every built-in preset", () => {
  for (const preset of SCHEDULE_PRESETS) {
    assert.equal(isSchedulePresetId(preset.id), true);
    if (preset.id === "custom") {
      assert.equal(cronForSchedulePreset("custom"), null);
    } else {
      const cron = cronForSchedulePreset(preset.id);
      assert.equal(cron, preset.cron);
      assert.equal(matchSchedulePreset(preset.cron), preset.id);
      assert.equal(matchSchedulePreset(`  ${preset.cron.replace(/ /g, "  ")}  `), preset.id);
    }
  }
  assert.equal(matchSchedulePreset("*/15 * * * *"), "custom");
  assert.equal(matchSchedulePreset(""), "custom");
  assert.equal(isSchedulePresetId("biweekly"), false);
});

test("describeCronExpression formats presets and common 5-field cron schedules", () => {
  assert.equal(describeCronExpression(""), "Not scheduled");
  assert.equal(describeCronExpression("0 * * * *"), "Every hour");
  assert.equal(describeCronExpression("0 9 * * *"), "Daily at 9:00");
  assert.equal(describeCronExpression("0 9 * * 1-5"), "Weekdays at 9:00");
  assert.equal(describeCronExpression("0 9 * * 1"), "Weekly (Mon 9:00)");
  assert.equal(describeCronExpression("* * * * *"), "Every minute");
  assert.equal(describeCronExpression("*/1 * * * *"), "Every minute");
  assert.equal(describeCronExpression("*/15 * * * *"), "Every 15 minutes");
  assert.equal(describeCronExpression("0 */4 * * *"), "Every 4 hours");
  assert.equal(describeCronExpression("30 * * * *"), "Hourly at :30");
  assert.equal(describeCronExpression("5 14 * * *"), "Daily at 14:05");
  assert.equal(describeCronExpression("30 8 * * 1-5"), "Weekdays at 8:30");
  assert.equal(describeCronExpression("0 10 * * 0,6"), "Weekends at 10:00");
  assert.equal(describeCronExpression("45 18 * * 5"), "Weekly (Fri 18:45)");
  assert.equal(describeCronExpression("0 7 * * 7"), "Weekly (Sun 7:00)");
  assert.equal(describeCronExpression("0 9 1 * *"), "Monthly (day 1 at 9:00)");
  // Complex expressions fall back to normalized cron text.
  assert.equal(describeCronExpression("0  9,17 * * 1,3,5"), "0 9,17 * * 1,3,5");
  assert.equal(describeCronExpression("not a cron"), "not a cron");
});

test("routineScheduleSummary resolves cron, webhook, and event descriptions", () => {
  assert.equal(routineScheduleSummary({ trigger_kind: "cron", schedule_summary: "", cron_expr: "0 9 * * 1-5" }), "Weekdays at 9:00");
  assert.equal(routineScheduleSummary({ trigger_kind: "cron", schedule_summary: "Custom summary", cron_expr: "0 9 * * 1-5" }), "Custom summary");
  assert.equal(routineScheduleSummary({ trigger_kind: "webhook", schedule_summary: "", cron_expr: "" }), "Webhook trigger");
  assert.equal(routineScheduleSummary({ trigger_kind: "event", schedule_summary: "", cron_expr: "" }, "A bot finished a turn"), "A bot finished a turn");
});

test("buildTimezoneOptions deduplicates and groups UTC, local, custom, and common zones", () => {
  const opts = buildTimezoneOptions("Pacific/Auckland", "America/New_York");
  assert.equal(opts[0]?.value, "UTC");
  assert.equal(opts[0]?.group, "Recommended");
  assert.equal(opts[1]?.value, "America/New_York");
  assert.equal(opts[1]?.label, "America/New_York (local)");
  assert.equal(opts[2]?.value, "Pacific/Auckland");
  assert.equal(opts[2]?.group, "Current");
  // No duplicate America/New_York in Common timezones
  assert.equal(opts.filter((o) => o.value === "America/New_York").length, 1);
});

test("formatBotBytes formats zero, invalid, and scaled byte counts", () => {
  assert.equal(formatBotBytes(0), "0 B");
  assert.equal(formatBotBytes(-10), "0 B");
  assert.equal(formatBotBytes(Number.NaN), "0 B");
  assert.equal(formatBotBytes(512), "512 B");
  assert.equal(formatBotBytes(1536), "1.5 KB");
  assert.equal(formatBotBytes(12 * 1024), "12 KB");
  assert.equal(formatBotBytes(2.5 * 1024 * 1024), "2.5 MB");
});

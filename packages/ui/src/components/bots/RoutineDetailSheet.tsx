import type { Bot, BotRoutine, BotRoutineNotifyOn, BotRoutineRun, BotRoutineRunStatus, BotRoutineTriggerKind } from "@octo/agent-client";
import { Check, MessageSquare, Pencil, Play, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  browserTimeZone,
  buildTimezoneOptions,
  cronForSchedulePreset,
  describeCronExpression,
  isSchedulePresetId,
  matchSchedulePreset,
  NOTIFY_ON_DETAIL,
  NOTIFY_ON_LABEL,
  NOTIFY_ON_SEGMENTS,
  ROUTINE_RUN_STATUS_LABEL,
  ROUTINE_TRIGGER_SOURCE_LABEL,
  routineScheduleSummary,
  SCHEDULE_PRESET_OPTIONS,
  TRIGGER_KIND_LABEL,
  TRIGGER_KIND_SEGMENTS,
  UNATTENDED_POLICY_LABEL,
  type SchedulePresetId,
} from "../../lib/bots";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, timeAgo } from "../../lib/format";
import { formatLocalDateTime } from "../../lib/formatLocal";
import { useNow } from "../../lib/hooks";
import { DETAIL_COLUMN } from "../../lib/panelColumn";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { useBlockFloating } from "../../state/workspace/useFloatingHere";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { CommandLine } from "../primitives/CommandLine";
import { Field } from "../primitives/Field";
import { FieldRow } from "../primitives/FieldRow";
import { Glyph } from "../primitives/Glyph";
import { IconMenu } from "../primitives/IconMenu";
import { INFO_ROW, InfoSection } from "../primitives/InfoList";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { Notice } from "../primitives/Notice";
import { DetailBackContext, DetailHeader, FormActions } from "../primitives/Panel";
import { ScrollArea } from "../primitives/ScrollArea";
import { Segmented } from "../primitives/Segmented";
import { Select, type SelectOption } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { StateGlyph } from "../primitives/StateGlyph";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";
import { ROUTINE_EVENT_TYPES, isRoutineEventType, routineEventFilter, routineEventSummary, type BotRoutineEventType } from "./routineEvents";

export type RoutineDetailPaneProps = {
  bot: Bot;
  routine: BotRoutine;
  freshSecret?: string | null | undefined;
  onSecretRotated?(secret: string | null): void;
  onEdit(): void;
  onDeleted(): void;
  onEditInChat(prompt: string): void;
};

export type RoutineFormProps = {
  bot: Bot;
  routine?: BotRoutine | undefined;
  onCancel(): void;
  onSaved(result: { routine: BotRoutine; webhookSecret?: string | null }): void;
};

const RUN_STATUS_TONE: Record<BotRoutineRunStatus, string> = {
  succeeded: "text-ok",
  failed: "text-err",
  running: "text-fg",
  queued: "text-fg-3",
  skipped_rate_limit: "text-warn",
};

/** Consistent status glyph for routine runs and routine list rows. */
export function RunStatusGlyph({ status, label }: { status: BotRoutineRunStatus; label?: boolean }) {
  switch (status) {
    case "running":
      return <StateGlyph state="working" size={12} box={16} {...(label ? { label: true } : {})} />;
    case "queued":
      return <StateGlyph state="queued" size={12} box={16} {...(label ? { label: true } : {})} />;
    case "failed":
      return <StateGlyph state="failed" size={12} box={16} {...(label ? { label: true } : {})} />;
    case "skipped_rate_limit":
      return <StateGlyph state="needs" size={12} box={16} {...(label ? { label: true } : {})} />;
    case "succeeded":
      return (
        <span className="grid size-4 shrink-0 place-items-center text-ok" title={label ? ROUTINE_RUN_STATUS_LABEL.succeeded : undefined}>
          <Glyph icon={Check} size={12} />
          {label && <span className="sr-only">{ROUTINE_RUN_STATUS_LABEL.succeeded}</span>}
        </span>
      );
  }
}

function buildWebhookUrl(bridgeUrl: string, path: string | undefined, routineId: string): string {
  const target = path || `/v1/webhooks/routines/${routineId}`;
  if (/^https?:\/\//i.test(target)) return target;
  const base = bridgeUrl.replace(/\/+$/, "");
  const origin = /^https?:\/\//i.test(base) ? base : "http://127.0.0.1:8790";
  return `${origin}${target.startsWith("/") ? target : `/${target}`}`;
}

function parseEventFilter(filter: Record<string, string> | undefined): { eventType: BotRoutineEventType; eventBot: string } {
  const rawType = filter?.event_type ?? "";
  const eventType: BotRoutineEventType = isRoutineEventType(rawType) ? rawType : "bot.turn_finished";
  const eventBot =
    eventType === "handoff.created" ? (filter?.from_bot ?? "") : eventType === "handoff.completed" ? (filter?.to_bot ?? "") : (filter?.bot ?? "");
  return { eventType, eventBot };
}

function DetailInfoRow(props: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className={INFO_ROW}>
      <span className="shrink-0 text-xs text-fg-3">{props.label}</span>
      <span className={cn("ml-auto min-w-0 truncate text-right text-fg", props.mono && "font-mono text-xs")}>{props.value}</span>
    </div>
  );
}

/**
 * Right-hand detail pane for a Bot routine inside `ListDetail`:
 * schedule metadata, instruction card, webhook endpoint & secret rotation, test run, inline delete confirm, and run history.
 */
export function RoutineDetailPane(props: RoutineDetailPaneProps) {
  const { bot, routine, freshSecret, onSecretRotated, onEdit, onDeleted, onEditInChat } = props;
  const { bridgeUrl } = useApp();
  const bots = useBots();
  const { loadRoutineRuns } = bots;
  const now = useNow(true, CLOCK_MINUTE_MS);

  const [toggling, setToggling] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<BotRoutineRun | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [runsLoaded, setRunsLoaded] = useState(() => routine.id in bots.state.runsByRoutine);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    loadRoutineRuns(bot.id, routine.id)
      .then(() => {
        if (live) setRunsLoaded(true);
      })
      .catch((e: unknown) => {
        if (live) {
          setRunsLoaded(true);
          setError(errorMessage(e));
        }
      });
    return () => {
      live = false;
    };
  }, [bot.id, routine.id, loadRoutineRuns]);

  const runs = (bots.state.runsByRoutine[routine.id] ?? []).slice(0, 20);
  const webhookUrl = buildWebhookUrl(bridgeUrl, routine.webhook_url, routine.id);
  const eventSummary = routine.trigger_kind === "event" ? routineEventSummary(routine.event_filter) : undefined;
  const scheduleSummary = routineScheduleSummary(routine, eventSummary);

  const handleToggle = async (next: boolean) => {
    setToggling(true);
    setError(null);
    try {
      await bots.updateRoutine(bot.id, routine.id, { enabled: next });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setToggling(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const run = await bots.testRoutine(bot.id, routine.id);
      setTestResult(run);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  const handleRotate = async () => {
    setRotating(true);
    setError(null);
    try {
      const res = await bots.rotateRoutineWebhook(bot.id, routine.id);
      onSecretRotated?.(res.webhook_secret ?? null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRotating(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError(null);
    try {
      await bots.deleteRoutine(bot.id, routine.id);
      onDeleted();
    } catch (e) {
      setError(errorMessage(e));
      setDeleting(false);
    }
  };

  const moreItems: MenuItem[] = [
    {
      id: "edit-chat",
      label: "Edit in chat",
      icon: MessageSquare,
      run: () => onEditInChat(`Edit your routine ${routine.name}: `),
    },
    ...(routine.trigger_kind === "webhook"
      ? [
          {
            id: "rotate",
            label: "Rotate secret",
            icon: RefreshCw,
            disabled: rotating,
            run: () => void handleRotate(),
          },
        ]
      : []),
    { id: "sep-delete", separator: true },
    {
      id: "delete",
      label: "Delete…",
      icon: Trash2,
      run: () => setConfirmDelete(true),
    },
  ];

  const headerMeta = [
    TRIGGER_KIND_LABEL[routine.trigger_kind],
    routine.enabled ? "Active" : "Paused",
    routine.last_run_at ? `Last run ${timeAgo(routine.last_run_at, now)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <article data-routine-detail className={cn("flex flex-col gap-4", DETAIL_COLUMN)} aria-label={routine.name}>
      <DetailHeader
        title={routine.name}
        meta={headerMeta}
        actions={
          <>
            <Switch
              checked={routine.enabled}
              disabled={toggling}
              label={routine.enabled ? `Pause ${routine.name}` : `Enable ${routine.name}`}
              onChange={(next) => void handleToggle(next)}
              className="mr-1"
            />
            <Button data-routine-test variant="primary" size="sm" icon={Play} loading={testing} onClick={() => void handleTest()}>
              {testing ? "Running…" : "Test"}
            </Button>
            <Button variant="quiet" size="sm" icon={Pencil} onClick={onEdit}>
              Edit
            </Button>
            <IconMenu label={`More actions for ${routine.name}`} items={moreItems} />
          </>
        }
      />

      {confirmDelete && (
        <FormActions
          note={
            <>
              Delete <span className="text-fg">{routine.name}</span>? Run history will be removed.
            </>
          }
          label={`Delete ${routine.name}`}
          className="px-2"
        >
          <Button variant="quiet" size="sm" disabled={deleting} onClick={() => setConfirmDelete(false)}>
            Cancel
          </Button>
          <Button variant="danger" size="sm" autoFocus loading={deleting} onClick={() => void handleDelete()}>
            Delete routine
          </Button>
        </FormActions>
      )}

      {error && (
        <Notice tone="error" form="line" className="px-2">
          {error}
        </Notice>
      )}

      {testResult && (
        <div className="px-2">
          <Notice
            tone={testResult.status === "failed" ? "error" : testResult.status === "skipped_rate_limit" ? "warn" : "success"}
            form="block"
            title={`Test run ${ROUTINE_RUN_STATUS_LABEL[testResult.status].toLowerCase()}`}
          >
            {testResult.error || testResult.summary || "Routine test triggered."}
          </Notice>
        </div>
      )}

      <InfoSection title="When to run">
        <DetailInfoRow label="Trigger" value={TRIGGER_KIND_LABEL[routine.trigger_kind]} />
        {routine.trigger_kind === "cron" && <DetailInfoRow label="Schedule" value={scheduleSummary} />}
        {routine.trigger_kind === "cron" && routine.cron_expr && <DetailInfoRow label="Cron" value={routine.cron_expr} mono />}
        {routine.trigger_kind === "cron" && <DetailInfoRow label="Timezone" value={routine.timezone || "UTC"} />}
        {routine.trigger_kind === "event" && <DetailInfoRow label="Event" value={scheduleSummary} />}
        {routine.next_run_at && <DetailInfoRow label="Next run" value={formatLocalDateTime(routine.next_run_at)} />}
        <DetailInfoRow label="Notify" value={NOTIFY_ON_LABEL[routine.notify_on]} />
        <DetailInfoRow label="Unattended policy" value={UNATTENDED_POLICY_LABEL[bot.unattended_policy]} />
      </InfoSection>

      <InfoSection title="Instruction">
        <div className="px-2">
          <Card surface="raised" padding="md">
            <p className="text-sm leading-relaxed wrap-anywhere whitespace-pre-wrap text-fg">{routine.instruction}</p>
          </Card>
        </div>
      </InfoSection>

      {routine.trigger_kind === "webhook" && (
        <InfoSection
          title="Webhook"
          aside={
            <Button variant="quiet" size="xs" icon={RefreshCw} loading={rotating} onClick={() => void handleRotate()}>
              Rotate secret
            </Button>
          }
        >
          <div className="flex flex-col gap-3 px-2 pt-1">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-fg-3">POST endpoint</span>
              <CommandLine command={webhookUrl} label="webhook URL" />
            </div>

            <div className="flex items-center gap-2 text-xs text-fg-2">
              <Glyph icon={ShieldCheck} size={14} className={routine.has_webhook_secret ? "text-ok" : "text-fg-3"} />
              <span>{routine.has_webhook_secret ? "Bearer secret configured" : "No bearer secret configured"}</span>
            </div>

            {freshSecret && (
              <Notice tone="warn" form="block" title="New bearer secret (shown once)">
                <p className="mb-2 text-xs text-fg-2">Store this token now. Send it in the Authorization: Bearer header.</p>
                <CommandLine command={freshSecret} label="bearer secret" />
              </Notice>
            )}
          </div>
        </InfoSection>
      )}

      <InfoSection title="Run history" aside={<span className="text-xs text-fg-3 tabular-nums">{runs.length}</span>}>
        {!runsLoaded && runs.length === 0 ? (
          <SkeletonList count={3} size="md" twoLine />
        ) : runs.length === 0 ? (
          <p className={cn(INFO_ROW, "text-fg-3")}>No runs recorded yet. Use Test to verify this routine now.</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {runs.map((run) => {
              const statusLabel = ROUTINE_RUN_STATUS_LABEL[run.status];
              const detailText = run.error ? <span className="text-err">{run.error}</span> : run.summary || undefined;
              return (
                <li key={run.id}>
                  <ListRow
                    size={detailText ? "lg" : "md"}
                    leading={<RunStatusGlyph status={run.status} />}
                    title={
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className={RUN_STATUS_TONE[run.status]}>{statusLabel}</span>
                        <span className="text-fg-3">·</span>
                        <span className="truncate text-fg-2">{ROUTINE_TRIGGER_SOURCE_LABEL[run.trigger_source]}</span>
                      </span>
                    }
                    meta={timeAgo(run.started_at, now)}
                    {...(detailText !== undefined ? { description: detailText } : {})}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </InfoSection>
    </article>
  );
}

/**
 * Inline create / edit form for a Bot routine inside `ListDetail`.
 * Wrapped in `<form onSubmit>` so Enter submits; Esc cancels (with inline discard confirmation when dirty).
 */
export function RoutineForm(props: RoutineFormProps) {
  const { bot, routine, onCancel, onSaved } = props;
  const bots = useBots();
  const parentBack = useContext(DetailBackContext);
  useBlockFloating();

  const localTz = useMemo(() => browserTimeZone(), []);
  const defaultTimezone = routine?.timezone || bots.state.settings?.timezone || localTz || "UTC";
  const initialCron = routine?.cron_expr || "0 9 * * 1-5";
  const initialPreset: SchedulePresetId = routine ? matchSchedulePreset(routine.cron_expr) : "weekdays_9";
  const initialEvent = parseEventFilter(routine?.event_filter);

  const [name, setName] = useState(routine?.name ?? "");
  const [trigger, setTrigger] = useState<BotRoutineTriggerKind>(routine?.trigger_kind ?? "cron");
  const [preset, setPreset] = useState<SchedulePresetId>(initialPreset);
  const [cronExpr, setCronExpr] = useState(initialCron);
  const [timezone, setTimezone] = useState(defaultTimezone);
  const [notifyOn, setNotifyOn] = useState<BotRoutineNotifyOn>(routine?.notify_on ?? "changes_only");
  const [instruction, setInstruction] = useState(routine?.instruction ?? "");
  const [eventType, setEventType] = useState<BotRoutineEventType>(initialEvent.eventType);
  const [eventBot, setEventBot] = useState(initialEvent.eventBot);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);

  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const cronRef = useRef<HTMLInputElement>(null);
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const lastField = useRef<HTMLElement | null>(null);

  const timezoneOptions = useMemo<SelectOption[]>(() => buildTimezoneOptions(timezone, localTz), [timezone, localTz]);
  const eventTypeOptions = useMemo<SelectOption[]>(() => ROUTINE_EVENT_TYPES.map((e) => ({ value: e.id, label: e.label })), []);
  // A bot's own events never start its own routines (harness rule), so it is not offered as a filter.
  const eventBotOptions = useMemo<SelectOption[]>(
    () => [{ value: "", label: "Any other bot" }, ...bots.state.bots.filter((b) => b.id !== bot.id).map((b) => ({ value: b.slug, label: b.name }))],
    [bots.state.bots, bot.id],
  );
  const eventBotLabel = ROUTINE_EVENT_TYPES.find((e) => e.id === eventType)?.botLabel ?? "Bot";

  const effectiveCron = (cronForSchedulePreset(preset) ?? cronExpr).trim();

  const dirty = routine
    ? name !== routine.name ||
      trigger !== routine.trigger_kind ||
      (trigger === "cron" && (effectiveCron !== routine.cron_expr || timezone !== (routine.timezone || defaultTimezone))) ||
      (trigger === "event" && (eventType !== initialEvent.eventType || eventBot !== initialEvent.eventBot)) ||
      notifyOn !== routine.notify_on ||
      instruction !== routine.instruction
    : name.trim() !== "" || instruction.trim() !== "" || trigger !== "cron" || preset !== "weekdays_9" || notifyOn !== "changes_only";

  const nameError = submitted && !name.trim() ? "Give the routine a name." : null;
  const cronError = submitted && trigger === "cron" && !effectiveCron ? "Enter a 5-field cron expression." : null;
  const instructionError = submitted && !instruction.trim() ? "Describe what this routine should check or produce." : null;

  const cancel = () => {
    if (!dirty) {
      parentBack?.back();
      onCancel();
      return;
    }
    setDiscarding(true);
    requestAnimationFrame(() => keepRef.current?.focus());
  };

  const keepEditing = () => {
    setDiscarding(false);
    requestAnimationFrame(() => (lastField.current?.isConnected ? lastField.current : nameRef.current)?.focus());
  };

  const handlePresetChange = (value: string) => {
    if (!isSchedulePresetId(value)) return;
    setPreset(value);
    const presetCron = cronForSchedulePreset(value);
    if (presetCron) setCronExpr(presetCron);
  };

  const save = async () => {
    setSubmitted(true);
    const cleanName = name.trim();
    const cleanInstruction = instruction.trim();
    if (!cleanName) {
      nameRef.current?.focus();
      return;
    }
    if (trigger === "cron" && !effectiveCron) {
      cronRef.current?.focus();
      return;
    }
    if (!cleanInstruction) {
      instructionRef.current?.focus();
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const schedulePayload =
        trigger === "cron"
          ? { cron_expr: effectiveCron, timezone, schedule_summary: describeCronExpression(effectiveCron) }
          : trigger === "event"
            ? { event_filter: routineEventFilter(eventType, eventBot), schedule_summary: routineEventSummary(routineEventFilter(eventType, eventBot)) }
            : { schedule_summary: "Webhook trigger" };

      if (routine) {
        const updated = await bots.updateRoutine(bot.id, routine.id, {
          name: cleanName,
          instruction: cleanInstruction,
          trigger_kind: trigger,
          notify_on: notifyOn,
          ...schedulePayload,
        });
        onSaved({ routine: updated });
      } else {
        const res = await bots.createRoutine(bot.id, {
          name: cleanName,
          instruction: cleanInstruction,
          trigger_kind: trigger,
          notify_on: notifyOn,
          enabled: true,
          ...schedulePayload,
        });
        onSaved({ routine: res.routine, webhookSecret: res.webhook_secret ?? null });
      }
    } catch (e) {
      setError(errorMessage(e));
      setSaving(false);
    }
  };

  return (
    <form
      noValidate
      data-routine-form
      aria-label={routine ? `Edit ${routine.name}` : "New routine"}
      className={cn("@container flex min-h-0 flex-1 flex-col", DETAIL_COLUMN)}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onFocus={(e) => {
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) lastField.current = e.target;
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          if (discarding) keepEditing();
          else cancel();
        }
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
      }}
    >
      <DetailBackContext value={parentBack ? { label: parentBack.label, back: cancel } : null}>
        <DetailHeader
          title={routine ? routine.name : "New routine"}
          meta={routine ? "Editing" : `Runs on ${bot.name} (${UNATTENDED_POLICY_LABEL[bot.unattended_policy]})`}
        />
      </DetailBackContext>

      <ScrollArea className="flex min-h-0 flex-1 flex-col gap-4 px-2 pt-2 pb-4">
        <Field label="Name" htmlFor={`${id}-name`} error={nameError} errorId={`${id}-name-error`}>
          <TextField
            id={`${id}-name`}
            ref={nameRef}
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Weekday morning brief"
            aria-required
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${id}-name-error` : undefined}
          />
        </Field>

        <Field label="Trigger">
          <Segmented<BotRoutineTriggerKind> label="Trigger kind" options={TRIGGER_KIND_SEGMENTS} value={trigger} onChange={setTrigger} />
        </Field>

        {trigger === "cron" && (
          <>
            <FieldRow
              fields={[
                {
                  id: `${id}-preset`,
                  label: "Schedule",
                  control: (
                    <Select
                      id={`${id}-preset`}
                      size="sm"
                      label="Schedule"
                      value={preset}
                      options={SCHEDULE_PRESET_OPTIONS}
                      onChange={handlePresetChange}
                      className="w-full"
                    />
                  ),
                },
                {
                  id: `${id}-tz`,
                  label: "Timezone",
                  control: (
                    <Select id={`${id}-tz`} size="sm" label="Timezone" value={timezone} options={timezoneOptions} onChange={setTimezone} className="w-full" />
                  ),
                },
              ]}
              hint={preset === "custom" ? "Enter a 5-field cron expression below." : `${describeCronExpression(effectiveCron)} · ${timezone}`}
            />

            {preset === "custom" && (
              <Field
                label="Cron expression"
                htmlFor={`${id}-cron`}
                error={cronError}
                errorId={`${id}-cron-error`}
                hint={cronExpr.trim() ? `Summary: ${describeCronExpression(cronExpr)}` : "5-field cron expression (minute hour day month weekday)."}
              >
                <TextField
                  id={`${id}-cron`}
                  ref={cronRef}
                  value={cronExpr}
                  onChange={(e) => setCronExpr(e.target.value)}
                  placeholder="0 9 * * 1-5"
                  spellCheck={false}
                  className="font-mono"
                  aria-invalid={cronError ? true : undefined}
                  aria-describedby={cronError ? `${id}-cron-error` : undefined}
                />
              </Field>
            )}
          </>
        )}

        {trigger === "event" && (
          <FieldRow
            fields={[
              {
                id: `${id}-event`,
                label: "When",
                control: (
                  <Select
                    id={`${id}-event`}
                    size="sm"
                    label="Event"
                    value={eventType}
                    options={eventTypeOptions}
                    onChange={(v) => {
                      if (isRoutineEventType(v)) setEventType(v);
                    }}
                    className="w-full"
                  />
                ),
              },
              {
                id: `${id}-event-bot`,
                label: eventBotLabel,
                control: (
                  <Select
                    id={`${id}-event-bot`}
                    size="sm"
                    label={eventBotLabel}
                    value={eventBot}
                    options={eventBotOptions}
                    onChange={setEventBot}
                    className="w-full"
                  />
                ),
              },
            ]}
            hint="This bot's own events never start its routines."
          />
        )}

        <Field label="Notify" hint={NOTIFY_ON_DETAIL[notifyOn]}>
          <Segmented<BotRoutineNotifyOn> label="Notify on" options={NOTIFY_ON_SEGMENTS} value={notifyOn} onChange={setNotifyOn} />
        </Field>

        <Field label="Instructions" htmlFor={`${id}-instruction`} error={instructionError} errorId={`${id}-instruction-error`}>
          <TextArea
            id={`${id}-instruction`}
            ref={instructionRef}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            rows={5}
            placeholder="What should this bot check or produce when the routine runs?"
            aria-required
            aria-invalid={instructionError ? true : undefined}
            aria-describedby={instructionError ? `${id}-instruction-error` : undefined}
          />
        </Field>

        {error && <Notice tone="error">{error}</Notice>}
      </ScrollArea>

      <div className="shrink-0 border-t border-line px-2 py-2">
        {discarding ? (
          <FormActions key="discard" note="Discard changes?" label="Discard changes">
            <Button size="sm" variant="quiet" ref={keepRef} onClick={keepEditing}>
              Keep editing
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => {
                parentBack?.back();
                onCancel();
              }}
            >
              Discard
            </Button>
          </FormActions>
        ) : (
          <FormActions key="actions">
            <Button size="sm" variant="quiet" disabled={saving} onClick={cancel}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" loading={saving}>
              {routine ? "Save changes" : "Create routine"}
            </Button>
          </FormActions>
        )}
      </div>
    </form>
  );
}

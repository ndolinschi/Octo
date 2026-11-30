import type { Bot, BotRoutine, BotRoutineRun, BotRoutineRunStatus, BotRoutineTriggerKind, BotRoutineTriggerSource } from "@octo/agent-client";
import { Check, Clock, Copy, MessageSquare, Play, RefreshCw, ShieldCheck, Trash2, Webhook, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, timeAgo } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useCopy } from "../../lib/hooksMore";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { Dialog } from "../primitives/Dialog";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { SectionHeader } from "../primitives/SectionHeader";
import { StateGlyph } from "../primitives/StateGlyph";
import { Spinner } from "../primitives/Status";
import { Switch } from "../primitives/Switch";

export type RoutineDetailSheetProps = {
  bot: Bot;
  routine: BotRoutine;
  initialSecret?: string | null;
  onClose(): void;
  onEditInChat(prompt: string): void;
};

const TRIGGER_META: Record<BotRoutineTriggerKind, { label: string; icon: typeof Clock }> = {
  cron: { label: "Cron", icon: Clock },
  webhook: { label: "Webhook", icon: Webhook },
  event: { label: "Event", icon: Zap },
};

const SOURCE_LABEL: Record<BotRoutineTriggerSource, string> = {
  schedule: "Schedule",
  webhook: "Webhook",
  event: "Event",
  manual_test: "Manual test",
};

const RUN_STATUS_META: Record<BotRoutineRunStatus, { label: string; text: string }> = {
  succeeded: { label: "Succeeded", text: "text-ok" },
  failed: { label: "Failed", text: "text-err" },
  running: { label: "Running", text: "text-fg" },
  queued: { label: "Queued", text: "text-fg-3" },
  skipped_rate_limit: { label: "Rate limited", text: "text-warn" },
};

function RunStatusGlyph({ status }: { status: BotRoutineRunStatus }) {
  switch (status) {
    case "running":
      return <StateGlyph state="working" size={12} box={16} />;
    case "queued":
      return <StateGlyph state="queued" size={12} box={16} />;
    case "failed":
      return <StateGlyph state="failed" size={12} box={16} />;
    case "skipped_rate_limit":
      return <StateGlyph state="needs" size={12} box={16} />;
    case "succeeded":
      return (
        <span className="grid size-4 shrink-0 place-items-center text-ok">
          <Glyph icon={Check} size={14} />
        </span>
      );
  }
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function buildWebhookUrl(bridgeUrl: string, path: string | undefined, routineId: string): string {
  const target = path || `/v1/webhooks/routines/${routineId}`;
  if (/^https?:\/\//.test(target)) return target;
  const base = bridgeUrl.replace(/\/+$/, "");
  return `${base}${target.startsWith("/") ? target : `/${target}`}`;
}

function DetailFieldRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="shrink-0 text-xs text-fg-3">{props.label}</span>
      <span className={cn("min-w-0 truncate text-right text-fg", props.mono && "font-mono text-xs")}>{props.value}</span>
    </div>
  );
}

/** Modal sheet inspecting one bot routine: schedule, instruction, webhook secret rotation, test run, and run history. */
export function RoutineDetailSheet(props: RoutineDetailSheetProps) {
  const { bot, routine, onClose, onEditInChat } = props;
  const { bridgeUrl } = useApp();
  const bots = useBots();
  const now = useNow(true, CLOCK_MINUTE_MS);

  const [toggling, setToggling] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<BotRoutineRun | null>(null);
  const [rotating, setRotating] = useState(false);
  const [freshSecret, setFreshSecret] = useState<string | null>(props.initialSecret ?? null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [runsLoaded, setRunsLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [urlCopied, copyUrl] = useCopy();
  const [secretCopied, copySecret] = useCopy();

  useEffect(() => {
    let live = true;
    bots
      .loadRoutineRuns(bot.id, routine.id)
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
  }, [bot.id, routine.id, bots]);

  const runs = (bots.state.runsByRoutine[routine.id] ?? []).slice(0, 20);
  const trigger = TRIGGER_META[routine.trigger_kind];
  const webhookUrl = buildWebhookUrl(bridgeUrl, routine.webhook_url, routine.id);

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
      setFreshSecret(res.webhook_secret ?? null);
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
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setDeleting(false);
    }
  };

  return (
    <Dialog
      title={routine.name}
      description={bot.name}
      width="md"
      onClose={onClose}
      footer={
        confirmDelete ? (
          <>
            <p className="basis-full text-sm text-fg-2 max-[420px]:order-last max-[420px]:basis-auto sm:flex-1 sm:basis-0">
              Delete <span className="text-fg">{routine.name}</span>? Run history will be removed.
            </p>
            <Button variant="quiet" size="sm" disabled={deleting} onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" loading={deleting} disabled={deleting} onClick={() => void handleDelete()}>
              Delete routine
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="quiet"
              size="sm"
              icon={Trash2}
              className="text-err! hover:text-err! min-[421px]:mr-auto min-[421px]:-ml-3"
              onClick={() => setConfirmDelete(true)}
            >
              Delete
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={MessageSquare}
              onClick={() => {
                onEditInChat(`Edit your routine ${routine.name}: `);
                onClose();
              }}
            >
              Edit in chat
            </Button>
            <Button data-routine-test variant="primary" size="sm" icon={Play} loading={testing} onClick={() => void handleTest()}>
              {testing ? "Running…" : "Test"}
            </Button>
          </>
        )
      }
    >
      <div data-routine-detail className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3 rounded-md bg-raised px-card py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Glyph icon={trigger.icon} size={14} className="shrink-0 text-fg-3" />
            <span className="text-sm text-fg">{trigger.label}</span>
            <span className="text-fg-3">·</span>
            <span className="truncate text-xs text-fg-2">{routine.enabled ? "Active" : "Paused"}</span>
          </div>
          <Switch checked={routine.enabled} disabled={toggling} label={`Toggle ${routine.name}`} onChange={(next) => void handleToggle(next)} />
        </div>

        {error && (
          <Notice tone="error" form="line">
            {error}
          </Notice>
        )}

        {testResult && (
          <Notice
            tone={testResult.status === "failed" ? "error" : testResult.status === "skipped_rate_limit" ? "warn" : "success"}
            form="block"
            title={`Test run ${RUN_STATUS_META[testResult.status].label.toLowerCase()}`}
          >
            {testResult.error || testResult.summary || "Routine test triggered."}
          </Notice>
        )}

        <section className="flex flex-col gap-1">
          <SectionHeader as="h3">When to run</SectionHeader>
          <Card surface="raised" padding="md">
            <div className="flex flex-col divide-y divide-line">
              <DetailFieldRow label="Schedule" value={routine.schedule_summary || "Not specified"} />
              {routine.cron_expr && <DetailFieldRow label="Cron" value={routine.cron_expr} mono />}
              <DetailFieldRow label="Timezone" value={routine.timezone || "UTC"} />
              {routine.next_run_at && <DetailFieldRow label="Next run" value={formatDateTime(routine.next_run_at)} />}
              <DetailFieldRow label="Notify" value={routine.notify_on === "changes_only" ? "Only on changes" : "Always"} />
            </div>
          </Card>
        </section>

        <section className="flex flex-col gap-1">
          <SectionHeader as="h3">Instruction</SectionHeader>
          <Card surface="raised" padding="md">
            <p className="text-sm leading-relaxed whitespace-pre-wrap text-fg">{routine.instruction}</p>
          </Card>
        </section>

        {routine.trigger_kind === "webhook" && (
          <section className="flex flex-col gap-1.5">
            <SectionHeader as="h3">Webhook</SectionHeader>
            <Card surface="raised" padding="md">
              <div className="flex flex-col gap-3">
                <div className="octo-code-surface flex min-h-ctl-md min-w-0 items-center gap-2 py-1 pr-1 pl-3">
                  <span className="shrink-0 rounded-xs bg-panel px-1.5 py-0.5 font-mono text-xs text-fg-2">POST</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg" title={webhookUrl}>
                    {webhookUrl}
                  </code>
                  <IconButton icon={urlCopied ? Check : Copy} size="xs" label={urlCopied ? "Copied" : "Copy webhook URL"} onClick={() => copyUrl(webhookUrl)} />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs text-fg-2">
                    <Glyph icon={ShieldCheck} size={14} className={routine.has_webhook_secret ? "text-ok" : "text-fg-3"} />
                    {routine.has_webhook_secret ? "Bearer secret configured" : "No bearer secret configured"}
                  </span>
                  <Button variant="secondary" size="xs" icon={RefreshCw} loading={rotating} onClick={() => void handleRotate()}>
                    Rotate secret
                  </Button>
                </div>

                {freshSecret && (
                  <Notice tone="warn" form="block" title="New bearer secret (shown once)">
                    <p className="mb-2 text-xs text-fg-2">Store this token now. Send it in the Authorization: Bearer header.</p>
                    <div className="octo-code-surface flex min-h-ctl-md min-w-0 items-center gap-2 py-1 pr-1 pl-3">
                      <code className="min-w-0 flex-1 font-mono text-xs break-all text-fg">{freshSecret}</code>
                      <IconButton
                        icon={secretCopied ? Check : Copy}
                        size="xs"
                        label={secretCopied ? "Copied" : "Copy bearer secret"}
                        onClick={() => copySecret(freshSecret)}
                      />
                    </div>
                  </Notice>
                )}
              </div>
            </Card>
          </section>
        )}

        <section className="flex flex-col gap-1">
          <SectionHeader as="h3" aside={<span className="text-xs text-fg-3 tabular-nums">{runs.length}</span>}>
            Run history
          </SectionHeader>
          {!runsLoaded && runs.length === 0 ? (
            <div className="flex items-center gap-2 px-1 py-3 text-xs text-fg-3">
              <Spinner size="xs" />
              <span>Loading runs…</span>
            </div>
          ) : runs.length === 0 ? (
            <Card surface="raised" padding="md">
              <p className="text-xs text-fg-3">No runs recorded yet. Use Test to verify this routine now.</p>
            </Card>
          ) : (
            <Card surface="raised" padding="none">
              <ul className="divide-y divide-line">
                {runs.map((run) => {
                  const status = RUN_STATUS_META[run.status];
                  return (
                    <li key={run.id} className="flex flex-col gap-1 px-card py-2">
                      <div className="flex items-center gap-2 text-xs">
                        <RunStatusGlyph status={run.status} />
                        <span className={cn("font-medium", status.text)}>{status.label}</span>
                        <span className="text-fg-3">·</span>
                        <span className="text-fg-2">{SOURCE_LABEL[run.trigger_source]}</span>
                        <span className="ml-auto shrink-0 text-fg-3 tabular-nums">{timeAgo(run.started_at, now)}</span>
                      </div>
                      {run.error ? (
                        <p className="pl-6 text-xs break-words text-err">{run.error}</p>
                      ) : run.summary ? (
                        <p className="pl-6 text-xs break-words text-fg-2">{run.summary}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </section>
      </div>
    </Dialog>
  );
}

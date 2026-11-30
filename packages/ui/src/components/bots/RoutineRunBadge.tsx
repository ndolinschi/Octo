import type { BotRoutineRun, BotRoutineRunStatus, BotRoutineTriggerSource } from "@octo/agent-client";
import { Clock, Webhook, Zap, type LucideIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { Glyph } from "../primitives/Glyph";

const TRIGGER_META: Record<BotRoutineTriggerSource, { icon: LucideIcon; label: string }> = {
  schedule: { icon: Clock, label: "Scheduled" },
  webhook: { icon: Webhook, label: "Webhook" },
  event: { icon: Zap, label: "Event" },
  manual_test: { icon: Clock, label: "Test run" },
};

const STATUS_META: Record<BotRoutineRunStatus, { dot: string; label: string | null; text?: string }> = {
  queued: { dot: "bg-fg-3", label: "Queued" },
  running: { dot: "bg-accent", label: "Running", text: "text-accent" },
  succeeded: { dot: "bg-ok", label: null },
  failed: { dot: "bg-err", label: "Failed", text: "text-err" },
  skipped_rate_limit: { dot: "bg-warn", label: "Rate-limited", text: "text-warn" },
};

/**
 * Compact quiet header pill distinguishing proactive routine runs from manual messages in a bot's persistent thread.
 */
export function RoutineRunBadge(props: { run: BotRoutineRun; className?: string }) {
  const { run, className } = props;
  const trigger = TRIGGER_META[run.trigger_source];
  const status = STATUS_META[run.status];
  const name = run.routine_name?.trim() || "Routine";
  const tipParts = [`${name} (${trigger.label})`, run.error ? `Error: ${run.error}` : run.summary].filter((part): part is string => Boolean(part));

  return (
    <div
      data-routine-run-badge={run.id}
      data-status={run.status}
      title={tipParts.join(" — ")}
      className={cn("inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 py-0.5 text-xs text-fg-2", className)}
    >
      <Glyph icon={trigger.icon} size={12} className="shrink-0 text-fg-3" />
      <span className="shrink-0 text-fg-3">Routine</span>
      <span aria-hidden className="text-fg-3">
        ·
      </span>
      <span className="min-w-0 truncate font-medium text-fg">{name}</span>
      <span aria-hidden className="text-fg-3">
        ·
      </span>
      <span className="shrink-0 text-fg-3">{trigger.label}</span>
      <span aria-hidden className={cn("ml-0.5 size-1.5 shrink-0 rounded-full", status.dot)} />
      {status.label && <span className={cn("shrink-0", status.text ?? "text-fg-3")}>{status.label}</span>}
    </div>
  );
}

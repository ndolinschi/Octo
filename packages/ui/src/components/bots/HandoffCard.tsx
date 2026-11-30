import type { BotHandoff, BotHandoffStatus } from "@octo/agent-client";
import { ArrowRight, ArrowUpRight, ChevronDown, ChevronRight, FileText } from "lucide-react";
import { useId, useState } from "react";
import { cn } from "../../lib/cn";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";

const STATUS_STYLE: Record<BotHandoffStatus, { label: string; dot: string; tone: string }> = {
  pending: { label: "Pending", dot: "bg-warn", tone: "text-warn" },
  running: { label: "Running", dot: "bg-accent", tone: "text-accent" },
  completed: { label: "Completed", dot: "bg-ok", tone: "text-ok" },
  failed: { label: "Failed", dot: "bg-err", tone: "text-err" },
};

/**
 * First-class timeline card for Hub→Spoke delegations and Spoke report-backs.
 */
export function HandoffCard(props: {
  handoff: BotHandoff;
  /** The bot whose thread is currently displayed; determines which peer the "Open" button jumps to. */
  currentBotId?: string;
  onOpenBot(botId: string): void;
  className?: string;
}) {
  const { handoff, currentBotId, onOpenBot, className } = props;
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();

  const status = STATUS_STYLE[handoff.status];
  const fromName = handoff.from_bot_name?.trim() || handoff.from_bot_id;
  const toName = handoff.to_bot_name?.trim() || handoff.to_bot_id;
  const openTargetId = currentBotId === handoff.to_bot_id ? handoff.from_bot_id : handoff.to_bot_id;
  const openTargetName = currentBotId === handoff.to_bot_id ? fromName : toName;
  const hasDetails =
    handoff.brief.trim().length > 0 ||
    handoff.artifact_paths.length > 0 ||
    Boolean(handoff.acceptance_criteria?.trim()) ||
    Boolean(handoff.result_summary?.trim());

  return (
    <section
      data-handoff-card={handoff.id}
      data-status={handoff.status}
      aria-label={`Handoff from ${fromName} to ${toName}: ${handoff.title}`}
      className={cn("flex min-w-0 flex-col gap-2 rounded-md border border-line bg-raised p-3 text-sm", className)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-fg-2">
          <span className="truncate font-medium text-fg">{fromName}</span>
          <Glyph icon={ArrowRight} size={12} className="shrink-0 text-fg-3" />
          <span className="truncate font-medium text-fg">{toName}</span>
        </span>
        <span
          className={cn(
            "ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-panel px-2 py-0.5 text-xs font-medium",
            status.tone,
          )}
        >
          <span aria-hidden className={cn("size-1.5 rounded-full", status.dot)} />
          {status.label}
        </span>
      </div>

      <p className="min-w-0 text-sm font-medium [overflow-wrap:anywhere] text-fg">{handoff.title}</p>

      {!expanded && handoff.result_summary && <p className="line-clamp-2 text-xs [overflow-wrap:anywhere] text-fg-2">{handoff.result_summary}</p>}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {hasDetails && (
          <Button
            variant="quiet"
            size="xs"
            icon={expanded ? ChevronDown : ChevronRight}
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            onClick={() => setExpanded((prev) => !prev)}
            className="-ml-1.5"
          >
            {expanded ? "Hide details" : "Details"}
          </Button>
        )}
        <Button variant="quiet" size="xs" iconEnd={ArrowUpRight} onClick={() => onOpenBot(openTargetId)} className="ml-auto">
          {`Open ${openTargetName}`}
        </Button>
      </div>

      {expanded && hasDetails && (
        <div id={detailsId} className="flex flex-col gap-2.5 border-t border-line pt-2.5 text-xs">
          {handoff.brief.trim().length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg-3">Brief</span>
              <p className="leading-relaxed [overflow-wrap:anywhere] text-fg-2">{handoff.brief}</p>
            </div>
          )}

          {handoff.acceptance_criteria?.trim() && (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg-3">Acceptance criteria</span>
              <p className="leading-relaxed [overflow-wrap:anywhere] text-fg-2">{handoff.acceptance_criteria}</p>
            </div>
          )}

          {handoff.artifact_paths.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg-3">Artifacts</span>
              <ul className="flex flex-col gap-1">
                {handoff.artifact_paths.map((artifactPath) => (
                  <li key={artifactPath} className="flex min-w-0 items-center gap-1.5 rounded-xs bg-panel px-2 py-1 font-mono text-fg-2">
                    <Glyph icon={FileText} size={12} className="shrink-0 text-fg-3" />
                    <span className="min-w-0 truncate" title={artifactPath}>
                      {artifactPath}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {handoff.result_summary?.trim() && (
            <div className="flex flex-col gap-1">
              <span className="font-medium text-fg-3">Result</span>
              <p className="leading-relaxed [overflow-wrap:anywhere] text-fg">{handoff.result_summary}</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

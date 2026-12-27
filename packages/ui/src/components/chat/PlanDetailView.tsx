import type { AccessMode, Plan } from "@octo/agent-client";
import { Check, Copy, SquareArrowOutUpRight } from "lucide-react";
import { memo, useMemo } from "react";
import { cn } from "../../lib/cn";
import { planTitle } from "../../lib/planTitle";
import { PLAN_APPROVE_LABEL, planNextModes, type PlanNextMode } from "../../lib/v7/approval";
import { Button } from "../primitives/Button";
import { FloatRoom } from "../primitives/floatRoom";
import { Glyph } from "../primitives/Glyph";
import { Notice } from "../primitives/Notice";
import { ScrollArea } from "../primitives/ScrollArea";
import { StateGlyph } from "../primitives/StateGlyph";
import { LazyMarkdown } from "./LazyMarkdown";

export type PlanDetailViewProps = {
  plan: Plan;
  /** `tab`: standalone `plan:<id>` tab (`bg-panel`, `data-plan-tab`); `pane`: `PlansPane` detail (`data-plan-detail`, `FloatRoom`). */
  surface: "tab" | "pane";
  busy: boolean;
  copied: boolean;
  running: boolean;
  problem: string | null;
  /** The project's permission level: it picks the filled approval. */
  access: AccessMode | undefined;
  onCopy(plan: Plan): void;
  onOpenInTab?: ((plan: Plan) => void) | undefined;
  onFocusChat?: (() => void) | undefined;
  onApprove(plan: Plan, nextMode: PlanNextMode): void;
};

/**
 * Shared full-height reading view for a plan, used by both standalone `PlanTab` and `PlansPane`.
 * A 40px header bar (the actions wrap under the title when narrow), status notices, copy/open/approve actions, and markdown body.
 */
export const PlanDetailView = memo(function PlanDetailView(props: PlanDetailViewProps) {
  const { plan, surface, busy, copied, running, problem, onCopy, onOpenInTab, onFocusChat, onApprove } = props;
  const approved = plan.status === "approved";
  const shown = useMemo(() => planTitle(plan.text), [plan.text]);
  const [first, second] = planNextModes(props.access);

  return (
    <div
      {...(surface === "tab" ? { "data-plan-tab": plan.status } : { "data-plan-detail": plan.status })}
      className={cn("flex h-full min-h-0 flex-col", surface === "tab" && "bg-panel")}
    >
      <header className="flex min-h-ctl-lg shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-pane py-1">
        <div className="flex min-w-64 flex-1 items-center gap-2 pl-2">
          {approved ? <Glyph icon={Check} size={14} className="shrink-0 text-ok" /> : <StateGlyph state="needs" />}
          <h2 className="min-w-0 truncate text-heading text-fg" title={shown.title}>
            {shown.title}
          </h2>
          <span className="shrink-0 text-xs text-fg-3">{approved ? "Approved" : "Approve to start"}</span>
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
          <Button variant="quiet" size="sm" onClick={() => onCopy(plan)}>
            <Glyph icon={copied ? Check : Copy} size={14} />
            {copied ? "Copied" : "Copy"}
          </Button>
          {onOpenInTab && (
            <Button variant="quiet" size="sm" onClick={() => onOpenInTab(plan)}>
              <Glyph icon={SquareArrowOutUpRight} size={14} />
              Open in tab
            </Button>
          )}
          {!approved && (
            <>
              {onFocusChat && (
                <Button variant="quiet" size="sm" disabled={busy} onClick={onFocusChat}>
                  Back to chat
                </Button>
              )}
              <Button variant="secondary" size="sm" disabled={busy || running} onClick={() => onApprove(plan, second)}>
                {PLAN_APPROVE_LABEL[second]}
              </Button>
              <Button variant="primary" size="sm" disabled={busy || running} loading={busy} onClick={() => onApprove(plan, first)}>
                {PLAN_APPROVE_LABEL[first]}
              </Button>
            </>
          )}
        </div>
      </header>
      {problem && (
        <div className="shrink-0 border-b border-line px-4 py-2">
          <Notice tone="error">{problem}</Notice>
        </div>
      )}
      {!approved && running && !problem && (
        <div className="shrink-0 border-b border-line px-4 py-2">
          <Notice tone="info">Octo is still working.</Notice>
        </div>
      )}
      <ScrollArea className="min-h-0 flex-1">
        <article className="mx-auto max-w-measure px-6 py-6">
          <LazyMarkdown text={shown.body} className="octo-prose" />
        </article>
        {surface === "pane" && <FloatRoom />}
      </ScrollArea>
    </div>
  );
});

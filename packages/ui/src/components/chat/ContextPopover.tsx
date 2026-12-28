import { useHost } from "../../state/host";
import { deviceMayWorkspace } from "../../lib/remoteDevice";
import type { ContextBreakdown, ContextOverview } from "@octo/agent-client";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { compactedLine, compactError } from "../../lib/compactNow";
import {
  cacheLine,
  canCompactContext,
  contextFallbackNote,
  contextHeadline,
  contextKey,
  contextMeterRows,
  contextSourceNote,
  contextView,
  formatContextTokens,
  lastTurnView,
  type ContextView,
} from "../../lib/contextView";
import { errorCode, errorMessage } from "../../lib/format";
import { useAppBridge } from "../../state/app";
import { useProject } from "../../state/project";
import { Button } from "../primitives/Button";
import { Popover } from "../primitives/Popover";
import { Spinner } from "../primitives/Status";

/** The context button's popover (decision 65), its own chunk: it loads when the button is first opened. */
export function ContextPopover(props: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  used: number;
  size: number;
  initialView?: ContextView | null | undefined;
  onOpenDetails(): void;
  onClose(): void;
}) {
  const bridge = useAppBridge();
  const { projectId, onEvent } = useProject();
  const [view, setView] = useState<ContextView>(() => props.initialView ?? lastTurnView(props.used, props.size));
  const [loading, setLoading] = useState(() => !props.initialView && Boolean(bridge.getContextOverview));
  const [compacting, setCompacting] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const mounted = useRef(true);
  const reqId = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const load = useCallback(() => {
    const getOverview = bridge.getContextOverview;
    if (!getOverview) return;
    const seq = (reqId.current += 1);
    getOverview.call(bridge, projectId).then(
      (raw: ContextOverview | ContextBreakdown) => {
        if (!mounted.current || reqId.current !== seq) return;
        setView(contextView(raw));
        setLoading(false);
      },
      // The numbers stay as they were (the last turn's); the popover says nothing more than it knew.
      () => {
        if (!mounted.current || reqId.current !== seq) return;
        setLoading(false);
      },
    );
  }, [bridge, projectId]);
  useEffect(load, [load]);
  // Parity B7: a turn, a compaction, a rewind, a note or an instruction file changed what the next request holds.
  useEffect(() => onEvent((e) => e.type === "context.updated" && load()), [onEvent, load]);
  const fallbackNote = contextFallbackNote(view);
  const sourceNote = contextSourceNote(view);
  const meterRows = contextMeterRows(view);
  const cache = cacheLine(view);
  const compact = deviceMayWorkspace(useHost().remoteDevice) ? bridge.compactNow : undefined;
  return (
    <Popover anchor={props.anchor} label="Context" side="top" align="end" onClose={props.onClose} className="w-[min(340px,calc(100vw-24px))]">
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-3 text-sm">
        <div className="flex flex-col gap-0.5">
          {/* 7c: focus lands here on open (the buttons may not exist yet while the numbers load, and focus fell to the page);
              Esc returns it to the ring (Popover). Programmatic focus: no ring. */}
          <p tabIndex={-1} data-autofocus className="text-heading text-fg focus:outline-none">
            {contextHeadline(view)}
          </p>
          {view.compacted && <p className="text-xs text-fg-3">{view.compacted}</p>}
          {fallbackNote && <p className="text-xs text-fg-3">{fallbackNote}</p>}
        </div>
        {sourceNote && <p className="text-fg-2">{sourceNote}</p>}
        {view.rows.length > 0 && (
          <>
            <div
              role="meter"
              aria-label="Context used"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={view.usedPercent ?? 0}
              className="flex h-1.5 shrink-0 overflow-hidden rounded-full bg-line"
            >
              {meterRows.map((r) => (
                <span key={r.id} className={cn("h-full", contextKey(r).segment)} style={{ width: `${r.percent}%` }} />
              ))}
            </div>
            <ul className="flex flex-col">
              {view.rows.map((r) => (
                <li key={r.id} data-context-part={r.id} className="flex h-ctl-sm items-center gap-2">
                  <span aria-hidden className={cn("size-2 shrink-0 rounded-2xs", contextKey(r).key)} />
                  <span className={cn("min-w-0 flex-1 truncate", r.kind === "free" ? "text-fg-3" : "text-fg-2")}>{r.label}</span>
                  <span className="shrink-0 font-mono text-xs text-fg-2 tabular-nums">{formatContextTokens(r.tokens, view.approx)}</span>
                  <span className="w-10 shrink-0 text-right font-mono text-xs text-fg-3 tabular-nums">{r.percent}%</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {loading && (
          <p className="flex items-center gap-2 text-xs text-fg-3">
            <Spinner /> Reading the context…
          </p>
        )}
        {cache && <p className="text-xs text-fg-3">{cache}</p>}
      </div>
      {/* Outside the scroller: the popover is capped, and "Compact now" adds a line. */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line p-3 text-sm">
        {note && (
          <p role="status" className="w-full text-xs text-fg-2">
            {note}
          </p>
        )}
        {compact && canCompactContext(view) && (
          <Button
            size="sm"
            variant="secondary"
            loading={compacting}
            onClick={() => {
              setCompacting(true);
              setNote(null);
              compact.call(bridge, projectId).then(
                (result) => {
                  if (!mounted.current) return;
                  setCompacting(false);
                  // The marker in the transcript comes with `agent.compacted`; the numbers with `context.updated`.
                  setNote(compactedLine(result));
                  load();
                },
                (e: unknown) => {
                  if (!mounted.current) return;
                  setCompacting(false);
                  setNote(compactError(errorCode(e)) ?? `Could not compact: ${errorMessage(e).replace(/\.$/, "")}.`);
                },
              );
            }}
          >
            Compact now
          </Button>
        )}
        <Button size="sm" variant="quiet" className="-mr-2 ml-auto" onClick={props.onOpenDetails}>
          Open context details
        </Button>
      </div>
    </Popover>
  );
}

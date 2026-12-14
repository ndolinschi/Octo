import { Check, Globe, X } from "lucide-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { cn } from "../../lib/cn";
import { durationText, runStatusText, runTone, stripAnsi, type RunTone } from "../../lib/commands/format";
import { isRunning, type RunView } from "../../lib/commands/runs";
import { extractLocalUrls } from "../../lib/commands/urls";
import { useNow } from "../../lib/hooks";
import type { GlyphState } from "../../lib/stateGlyph";
import { usePanelVisible } from "../../state/panelVisible";
import { useRunOutput } from "../../state/projectRuns";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { EmptyState } from "../primitives/EmptyState";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { StateGlyph } from "../primitives/StateGlyph";
import { useRuns } from "./RunsContext";

const TONE: Record<RunTone, string> = { run: "text-fg-2", ok: "text-ok", err: "text-err", muted: "text-fg-3" };
const GLYPH: Record<RunTone, GlyphState> = { run: "working", ok: "idle", err: "failed", muted: "idle" };
/** How far from the end still counts as following the output. */
const FOLLOW_SLACK_PX = 24;

/**
 * The runs of this review and the output of the selected one, under the diff (decision 68). In a "Run: name" tab (`tab`) the
 * header is the one status line (decision 91): name · state glyph · the command in dim mono · duration at the right · Stop or
 * Re-run — no chip and no second row repeating the status. In a review's panel the header lists the runs, each with its status,
 * and the body starts with the command line. Output streams in as `command.output` events and follows the end until the reader
 * scrolls up. Nothing animates except the glyph of a run that is running.
 */
export function RunPanel({ tab }: { /** The "Run: name" tab (decision 68): fills its tab, names the command, has no close button. */ tab?: string } = {}) {
  const r = useRuns();
  const ws = useOptionalWorkspace();
  const visible = usePanelVisible();
  const standalone = tab !== undefined;
  const cur = r.current;
  const liveOutput = useRunOutput(standalone && cur ? cur.run.id : null);
  const rawOutput = standalone ? liveOutput : (cur?.output ?? "");
  const localUrl = useMemo(() => (cur ? extractLocalUrls(rawOutput)[0] : undefined), [cur, rawOutput]);
  if (!r.panelOpen && tab === undefined) return null;
  const action =
    cur &&
    (isRunning(cur.run) ? (
      <Button size="sm" variant="secondary" onClick={() => void r.stop(cur.run.id)}>
        Stop
      </Button>
    ) : (
      <Button size="sm" variant="secondary" disabled={!r.worktreePresent} onClick={() => void r.start(cur.run.name)}>
        Re-run
      </Button>
    ));
  return (
    <section
      aria-label={standalone ? `Runs of ${tab}` : "Command runs"}
      className={cn("flex min-h-0 flex-col bg-panel", standalone ? "flex-1" : "h-1/3 min-h-48 shrink-0 border-t border-line")}
    >
      <header
        className={cn("flex shrink-0 items-center gap-2 shadow-[inset_0_-1px_0_var(--octo-line)]", standalone ? "h-ctl-lg pr-pane pl-4" : "min-h-ctl-md px-3")}
      >
        {standalone ? (
          cur ? (
            <RunLine v={cur} visible={visible} />
          ) : (
            <span className="min-w-0 flex-1 truncate text-heading text-fg">{tab}</span>
          )
        ) : (
          <div role="tablist" aria-label="Runs of this review" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {r.runs.map((v) => (
              <Button
                key={v.run.id}
                role="tab"
                variant="quiet"
                size="sm"
                aria-selected={cur?.run.id === v.run.id}
                pressed={cur?.run.id === v.run.id}
                onClick={() => r.select(v.run.id)}
              >
                {v.run.name}
                <span className={TONE[runTone(v.run)]}>{runStatusText(v.run)}</span>
              </Button>
            ))}
            {r.runs.length === 0 && <span className="px-2 text-xs text-fg-3">No runs yet</span>}
          </div>
        )}
        {localUrl && ws && (
          <Button size="sm" variant="secondary" icon={Globe} onClick={() => ws.openBrowser({ url: localUrl })}>
            Open in Browser
          </Button>
        )}
        {action}
        {!standalone && <IconButton icon={X} label="Close the run panel" onClick={r.closePanel} />}
      </header>
      {r.error && (
        <div className={cn("shrink-0 border-b border-line py-2", standalone ? "px-4" : "px-3")}>
          <Notice tone="error">{r.error}</Notice>
        </div>
      )}
      {cur ? (
        <RunBody v={cur} output={rawOutput} withLine={!standalone} standalone={standalone} visible={visible} />
      ) : !standalone ? (
        <p className="px-3 py-3 text-sm text-fg-3">Use Run in the header to start a command in this review's copy of the code.</p>
      ) : (
        <EmptyState
          title="Not run yet"
          actions={
            <Button size="sm" variant="secondary" onClick={() => void r.start(tab)}>
              Run {tab}
            </Button>
          }
        />
      )}
    </section>
  );
}

/**
 * Name · state glyph · command (dim mono) · duration: the whole status of a run, once. A finished run also says how in words
 * (B10): "Passed" with the done check, as a failure says "Failed (exit 2)".
 */
function RunLine({ v, visible }: { v: RunView; visible: boolean }) {
  const run = v.run;
  const tone = runTone(run);
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <span className="shrink-0 text-heading text-fg">{run.name}</span>
      <span title={runStatusText(run)} className="flex shrink-0">
        {tone === "ok" ? (
          <span className="flex text-ok">
            <Glyph icon={Check} size={14} />
          </span>
        ) : (
          <StateGlyph state={GLYPH[tone]} label />
        )}
      </span>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-3" title={`${run.command} in ${run.cwd}`}>
        {run.command}
      </span>
      {(tone === "err" || tone === "ok") && <span className={cn("shrink-0 text-xs", TONE[tone])}>{runStatusText(run)}</span>}
      <span className="shrink-0 text-xs text-fg-3 tabular-nums">
        {isRunning(run) ? <LiveDuration startedAt={run.started_at} visible={visible} /> : durationText(run.duration_ms)}
      </span>
    </div>
  );
}

function RunBody({ v, output, withLine, standalone, visible }: { v: RunView; output: string; withLine: boolean; standalone: boolean; visible: boolean }) {
  const run = v.run;
  const text = useMemo(() => stripAnsi(output), [output]);
  const box = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    following.current = true;
  }, [run.id]);
  useLayoutEffect(() => {
    const el = box.current;
    if (visible && el && following.current) el.scrollTop = el.scrollHeight;
  }, [text, run.id, visible]);
  const notes = [run.truncated && "Output cut at 5 MB", v.clipped && "Earlier output not shown"].filter(Boolean);
  return (
    <>
      {(withLine || notes.length > 0) && (
        <p className={cn("flex shrink-0 flex-wrap items-center gap-x-3 py-1.5 text-xs text-fg-3", standalone ? "px-4" : "px-3")}>
          {withLine && (
            <>
              <span className={cn("font-medium", TONE[runTone(run)])}>{runStatusText(run)}</span>
              <span className="min-w-0 truncate font-mono" title={`${run.command} in ${run.cwd}`}>
                {run.command}
              </span>
              {isRunning(run) ? (
                <LiveDuration startedAt={run.started_at} visible={visible} />
              ) : (
                <span className="tabular-nums">{durationText(run.duration_ms)}</span>
              )}
            </>
          )}
          {notes.map((n) => (
            <span key={String(n)}>{n}</span>
          ))}
        </p>
      )}
      <pre
        ref={box}
        aria-label={`Output of ${run.name}`}
        onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
        }}
        className={cn(
          "min-h-0 flex-1 overflow-y-auto font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg focus-inset",
          standalone ? "px-4 pt-2 pb-4" : "px-3 pb-2",
        )}
      >
        {text || (isRunning(run) ? "Waiting for output…" : "No output.")}
      </pre>
    </>
  );
}

/** Ticks only while a run is running and visible (decision 76). */
function LiveDuration({ startedAt, visible }: { startedAt: string; visible: boolean }) {
  const now = useNow(visible, 1000, !visible);
  return <span className="tabular-nums">{durationText(Math.max(0, now - Date.parse(startedAt)))}</span>;
}

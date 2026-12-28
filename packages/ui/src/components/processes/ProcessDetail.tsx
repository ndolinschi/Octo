import { Check, Copy, GitBranch, Globe, OctagonX, RotateCw, Square } from "lucide-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { cn } from "../../lib/cn";
import { durationText, stripAnsi } from "../../lib/commands/format";
import { extractLocalUrls } from "../../lib/commands/urls";
import { useNow } from "../../lib/hooks";
import { useCopy } from "../../lib/hooksMore";
import { DETAIL_COLUMN } from "../../lib/panelColumn";
import {
  canRestartProcess,
  isProcessActive,
  processCommand,
  processCwd,
  processKindLabel,
  processName,
  processPid,
  processStartedAt,
  processStatusText,
  processTone,
  type ProcessItem,
} from "../../lib/processes/model";
import { usePanelVisible } from "../../state/panelVisible";
import { useRunOutput } from "../../state/projectRuns";
import { useOptionalWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { CommandLine } from "../primitives/CommandLine";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { DetailHeader } from "../primitives/Panel";

const TONE_CLASS = {
  run: "text-fg-2",
  ok: "text-ok",
  err: "text-err",
  muted: "text-fg-3",
} as const;

const FOLLOW_SLACK_PX = 24;

const FACT = "relative pl-5 whitespace-nowrap before:absolute before:left-2 before:font-sans before:font-normal before:text-fg-3 before:content-['·']";

/**
 * Detail view of a chosen command run or background worker: header with Open in Browser, Restart, Stop and Kill (`SIGTERM` / `SIGKILL`),
 * exact command line, working directory, PID/timing facts, and auto-following output / stderr tail.
 */
export function ProcessDetail(props: {
  item: ProcessItem;
  worktree?: string | null;
  busy: string | null;
  canManage: boolean;
  canRestart?: boolean;
  onStop(): void;
  onKill(): void;
  onRestart(): void;
}) {
  const { item, busy, canManage } = props;
  const ws = useOptionalWorkspace();
  const visible = usePanelVisible();
  const liveOutput = useRunOutput(item.kind === "command" ? item.run.id : null);
  const [copied, copy] = useCopy();
  const box = useRef<HTMLPreElement>(null);
  const following = useRef(true);

  const name = processName(item);
  const command = processCommand(item);
  const pid = processPid(item);
  const cwd = processCwd(item);
  const startedAt = processStartedAt(item);
  const active = isProcessActive(item);
  const restartable = props.canRestart ?? canRestartProcess(item);
  const text = useMemo(() => (item.kind === "command" ? stripAnsi(liveOutput) : stripAnsi(item.worker.output ?? "")), [item, liveOutput]);
  const localUrl = useMemo(() => (item.kind === "command" ? extractLocalUrls(text)[0] : undefined), [item.kind, text]);
  const rawWs = item.kind === "command" ? item.run.workspace_id : item.worker.workspace_id;
  const worktree = props.worktree ?? (rawWs && rawWs !== "shared" ? "Worktree" : null);

  useLayoutEffect(() => {
    following.current = true;
  }, [item.key]);

  useLayoutEffect(() => {
    const el = box.current;
    if (visible && el && following.current) el.scrollTop = el.scrollHeight;
  }, [text, item.key, visible]);

  const tone = processTone(item);
  const statusWords = processStatusText(item);
  const ticking = item.kind === "command" ? item.run.status === "running" : item.worker.status === "running" || item.worker.status === "busy";
  const notes = item.kind === "command" ? [item.run.truncated && "Output cut at 5 MB", item.clipped && "Earlier output not shown"].filter(Boolean) : [];

  return (
    <article data-process-detail={item.key} aria-label={name} className={cn("flex flex-col gap-3", DETAIL_COLUMN)}>
      <DetailHeader
        title={name}
        meta={
          // Each fact carries its "·" in the gap before it; the -ml-5 puts a line's first gap outside the clipped paragraph,
          // so no line starts or ends with a dot.
          <span className="-ml-5 flex flex-wrap items-center">
            <span className={cn(FACT, "font-medium", TONE_CLASS[tone])}>{statusWords}</span>
            <span className={FACT}>{processKindLabel(item)}</span>
            {worktree && (
              <span className={FACT}>
                <span
                  data-process-worktree
                  title={`Worktree: ${worktree}`}
                  className="inline-flex max-w-52 min-w-0 items-center gap-1 rounded-sm bg-hover px-1.5 py-0.5 font-mono text-fg-2"
                >
                  <Glyph icon={GitBranch} size={12} className="shrink-0 text-fg-3" />
                  <span className="truncate">{worktree}</span>
                </span>
              </span>
            )}
            {pid !== undefined && (
              <span data-process-pid={pid} className={cn(FACT, "font-mono tabular-nums")}>
                PID {pid}
              </span>
            )}
            {ticking && startedAt ? (
              <span className={FACT}>
                <LiveDuration startedAt={startedAt} visible={visible} />
              </span>
            ) : item.kind === "command" && item.run.duration_ms > 0 ? (
              <span className={cn(FACT, "tabular-nums")}>{durationText(item.run.duration_ms)}</span>
            ) : null}
          </span>
        }
        actions={
          <>
            {canManage && restartable && (
              <Button variant="secondary" size="sm" icon={RotateCw} data-process-restart disabled={busy !== null} onClick={props.onRestart}>
                Restart
              </Button>
            )}
            {canManage && active && item.kind === "command" && (
              <Button
                variant="quiet"
                size="sm"
                icon={Square}
                data-process-stop
                disabled={busy !== null}
                title="Gracefully stop this process (SIGTERM)"
                onClick={props.onStop}
              >
                Stop
              </Button>
            )}
            {canManage && active && (
              <Button
                variant="danger"
                size="sm"
                icon={OctagonX}
                data-process-kill
                disabled={busy !== null}
                title="Force-kill this process immediately (SIGKILL)"
                onClick={props.onKill}
              >
                Kill
              </Button>
            )}
          </>
        }
      />

      <div className="flex flex-col gap-3 px-2">
        <CommandLine command={command} label="command" />

        {localUrl && ws && (
          <div className="flex min-h-ctl-sm items-center justify-between gap-2">
            <span className="min-w-0 truncate font-mono text-xs text-fg-2" title={localUrl}>
              {localUrl}
            </span>
            <Button variant="secondary" size="sm" icon={Globe} onClick={() => ws.openBrowser({ url: localUrl })}>
              Open in Browser
            </Button>
          </div>
        )}

        {cwd && (
          <p className="truncate font-mono text-xs text-fg-3" title={cwd}>
            Folder: {cwd}
          </p>
        )}

        <div className="flex flex-col gap-1.5">
          <div className="flex min-h-ctl-sm items-center justify-between gap-2">
            <span className="text-xs text-fg-3">
              {item.kind === "command" ? "Process output" : "Worker stderr tail"}
              {notes.length > 0 && ` · ${notes.join(" · ")}`}
            </span>
            {text.length > 0 && (
              <IconButton icon={copied ? Check : Copy} size="sm" label={copied ? "Copied output" : "Copy output"} onClick={() => copy(text)} />
            )}
          </div>
          <pre
            ref={box}
            data-process-output
            aria-label={`Output of ${name}`}
            onScroll={(e) => {
              const el = e.currentTarget;
              following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
            }}
            className="max-h-[58vh] min-h-32 overflow-y-auto overscroll-contain rounded-md bg-code-bg p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-fg focus-inset"
          >
            {text || (item.kind === "command" ? (active ? "Waiting for output…" : "No output.") : "No diagnostic output on stderr.")}
          </pre>
        </div>
      </div>
    </article>
  );
}

function LiveDuration({ startedAt, visible }: { startedAt: string; visible: boolean }) {
  const now = useNow(visible, 1000, !visible);
  return <span className="tabular-nums">{durationText(Math.max(0, now - Date.parse(startedAt)))}</span>;
}

import { lazy, Suspense, useMemo, useState, type ReactNode } from "react";
import { Button } from "../primitives/Button";
import { cn } from "../../lib/cn";
import { structured } from "../../lib/table";
import { acpCall } from "../../lib/tools";
import { isAbsolutePath, looksLikeDiff } from "../../lib/toolsMore";
import { useOptionalCode } from "../../state/code";
import {
  callSummary,
  clockTime,
  commandOf,
  editView,
  inputPairs,
  rawInput,
  readTarget,
  skillNameOf,
  stoppedLine,
  toolKind,
  unwrapSkillContent,
  viewState,
  type ToolKind,
} from "../../lib/toolView";
import { type ToolUse, type TurnEnd } from "../../lib/transcript";
import { stepState } from "../../lib/turnEnding";
import { HighlightedCode } from "../shared/Markdown";
import { PluginSlot } from "../shared/PluginSlot";
import { EditBody } from "./tools/EditBody";
import { BodyFrame, INSET, useCallTimes, type RawCall } from "./tools/parts";
import { ReadBody } from "./tools/ReadBody";
import { ShellBody } from "./tools/ShellBody";
import { useTranscript } from "./transcriptContext";

/** Tabular tool results load the table component with the first one (its own chunk). */
const DataTable = lazy(() => import("../shared/DataTable").then((m) => ({ default: m.DataTable })));
const Pairs = lazy(() => import("../shared/DataTable").then((m) => ({ default: m.Pairs })));
const Markdown = lazy(() => import("../shared/Markdown").then((m) => ({ default: m.Markdown })));

/** At most this many lines of an unknown tool's text result are drawn. */
const RESULT_CAP = 200;

/**
 * The opened tool call (retest3 G1, toolpolish): an action with its outcome, by kind — a command's output tail and exit, a read's
 * lines, an edit's inline diff (a run of edits of one file as one diff), anything else as a key–value view. A call a stop or a
 * refusal cut short is one plain line. Every body ends in one action line with "Raw" (what the agent sent and got back).
 */
export function ToolDetail({
  use,
  more = [],
  end = null,
  interrupted = false,
}: {
  use: ToolUse;
  more?: readonly ToolUse[];
  end?: TurnEnd;
  /** A restart cut the turn (its stored exchange is `interrupted`). */
  interrupted?: boolean;
}) {
  const ctx = useTranscript();
  const result = ctx.results.get(use.id);
  const state = viewState(stepState(result, ctx.agentRunning, end, interrupted), result);
  const times = useCallTimes(use);
  const kind = toolKind(use.name, use.input);
  const output = result ? result.content : null;
  const stopped = state === "stopped" ? stoppedLine(result, end, clockTime(times.end), interrupted) : null;
  const failed = state === "error" ? (output ?? "").trim() || "The tool failed without saying why." : null;
  const uses = useMemo(() => [use, ...more], [use, more]);
  const raw = useMemo(
    () => ({
      input: uses.map((u) => rawInput(u.name, u.input)).join("\n\n"),
      result: uses.length === 1 ? output : uses.map((u) => ctx.results.get(u.id)?.content ?? "").join("\n\n"),
    }),
    [uses, output, ctx.results],
  );
  const views = useMemo(
    () =>
      kind === "edit"
        ? uses.flatMap((u) => {
            const v = editView(u.name, u.input, ctx.results.get(u.id)?.content ?? "");
            return v ? [v] : [];
          })
        : [],
    [kind, uses, ctx.results],
  );

  let body: ReactNode = null;
  if (kind === "shell") {
    const command = commandOf(use.name, use.input);
    if (command) {
      body = (
        <ShellBody
          command={command}
          output={stopped ? null : output}
          state={state}
          start={times.start}
          end={times.end}
          raw={raw}
          {...(stopped ? { stopped } : {})}
        />
      );
    }
  }
  if (body === null && stopped) {
    body = <BodyFrame kind="stopped" raw={raw} lead={<span className="text-fg-2">{stopped}</span>} />;
  }
  if (body === null && kind === "read") {
    const target = readTarget(use.name, use.input);
    if (target) body = <ReadBody target={target} content={output} failed={failed} raw={raw} />;
  }
  if (body === null && kind === "edit" && views.length > 0) {
    body = <EditBody views={views} start={times.start} failed={failed} raw={raw} />;
  }
  if (body === null && kind === "skill") {
    body = <SkillBody use={use} output={output} failed={failed} raw={raw} />;
  }
  // An ACP delete: the row names the file; the body says what happened (the path and the empty result stay under Raw).
  if (body === null && use.name === "delete" && acpCall(use.name, use.input) && !failed) {
    body = <BodyFrame kind="delete" raw={raw} lead={<span>The file was deleted.</span>} />;
  }
  body ??= <OtherBody use={use} kind={kind} output={output} failed={failed} raw={raw} />;

  return (
    <PluginSlot
      name="chat.tool.result"
      context={{
        slot: "chat.tool.result",
        toolUse: { id: use.id, name: use.name, input: use.input },
        ...(result
          ? {
              toolResult: {
                content: result.content,
                isError: result.is_error,
                durationMs: result.duration_ms,
              },
            }
          : {}),
        output,
        content: output,
      }}
      fallback={body}
    />
  );
}

/** Loaded agent skill: shows the skill name and its unwrapped Markdown instructions cleanly. */
function SkillBody({ use, output, failed, raw }: { use: ToolUse; output: string | null; failed: string | null; raw: RawCall }) {
  const unwrapped = useMemo(() => (output !== null ? unwrapSkillContent(output) : null), [output]);
  const skillName = skillNameOf(use.name, use.input, output) || unwrapped?.name || "";
  const body = unwrapped?.markdown ?? "";
  return (
    <BodyFrame kind="skill" raw={raw} lead={skillName ? <span className="font-mono text-xs">{skillName}</span> : <span>Skill</span>}>
      {failed ? (
        <p className={cn(INSET, "text-err")}>{failed}</p>
      ) : body ? (
        <div className={cn("max-h-96 overflow-y-auto", INSET)}>
          <Suspense fallback={<pre className="font-mono text-xs leading-5 whitespace-pre-wrap text-fg-2">{body}</pre>}>
            <Markdown text={body} className="octo-prose octo-prose-compact" />
          </Suspense>
        </div>
      ) : null}
    </BodyFrame>
  );
}

/** Search, fetch and unknown tools: one summary line, the input as key–value rows, the result (a table when tabular, decision 44). */
function OtherBody({ use, kind, output, failed, raw }: { use: ToolUse; kind: ToolKind; output: string | null; failed: string | null; raw: RawCall }) {
  const code = useOptionalCode();
  const shorten = (path: string) => {
    const hit = code && isAbsolutePath(path) ? code.locate(path) : null;
    return hit ? `${hit.folder}/${hit.path}` : path;
  };
  // The row already says what was looked for: the action line keeps only how many results came back.
  const summary = callSummary(kind, use.name, use.input, failed ? null : output, shorten);
  const count = /· (\d+ results?)$/.exec(summary)?.[1] ?? "";
  const pairs = useMemo(() => inputPairs(use.name, use.input), [use.name, use.input]);
  const acp = acpCall(use.name, use.input);
  return (
    <BodyFrame kind="other" raw={raw} lead={count ? <span>{count}</span> : output !== null && !output.trim() && !failed && <span>No output</span>}>
      {pairs.length > 0 && (
        <dl className={cn("grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1", INSET)}>
          {pairs.map((p) => (
            <div key={p.key} className="contents">
              <dt className="text-fg-3">{p.key}</dt>
              <dd className={cn("min-w-0 wrap-anywhere text-fg-2", p.mono && "font-mono")}>{p.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {failed ? (
        <p className={cn(INSET, pairs.length > 0 && "border-t border-line", "text-err")}>{failed}</p>
      ) : (
        output !== null && output.trim() !== "" && <ResultView body={output} bordered={pairs.length > 0} />
      )}
      {pairs.length === 0 && output === null && !failed && <p className={cn(INSET, "text-fg-3")}>{acp ? acp.title : use.name}: no input.</p>}
    </BodyFrame>
  );
}

function ResultView({ body, bordered }: { body: string; bordered: boolean }) {
  // Decision 44: a tabular result (CSV, JSON rows) is a table and a short key–value result a list; "Text" shows it as text.
  const shape = useMemo(() => structured(body), [body]);
  const [text, setText] = useState(false);
  const lines = useMemo(() => body.split("\n"), [body]);
  return (
    <div className={cn(bordered && "border-t border-line")}>
      {shape && (
        <div className="flex justify-end px-2 pt-1">
          <Button variant="quiet" size="xs" pressed={text} onClick={() => setText((x) => !x)}>
            {text ? "Table" : "Text"}
          </Button>
        </div>
      )}
      {shape && !text ? (
        <div data-tool-table className="max-h-96 overflow-y-auto px-3 pb-1">
          <Suspense fallback={<p className="h-row" aria-busy />}>
            {shape.kind === "table" ? (
              <DataTable table={shape.table} tone="code" />
            ) : (
              <div className="pb-2">
                <Pairs pairs={shape.pairs} />
              </div>
            )}
          </Suspense>
        </div>
      ) : body.trim() ? (
        <pre className="max-h-64 overflow-auto px-3 py-2 font-mono leading-5 whitespace-pre-wrap text-fg-2">
          {/* A diff (a patch) gets the chat's diff colours. */}
          <HighlightedCode code={lines.slice(0, RESULT_CAP).join("\n")} lang={looksLikeDiff(body) ? "diff" : undefined} />
          {lines.length > RESULT_CAP && `\n… ${lines.length - RESULT_CAP} more lines (Raw has them all)`}
        </pre>
      ) : null}
    </div>
  );
}

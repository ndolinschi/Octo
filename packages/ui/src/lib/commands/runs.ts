import type { BridgeEvent, CommandRun } from "@octo/agent-client";
import { stripAnsi } from "./format";

/** Output kept in memory per run; the harness caps a run at 5 MB, the panel keeps the end of it. */
export const OUTPUT_KEEP = 256 * 1024;
/** Slack kept before trimming leading chunks so high-frequency streaming avoids O(N^2) string copies. */
export const OUTPUT_SLACK = 32 * 1024;
const CHUNK_MERGE_LIMIT = 4096;

type OutputBuffer = {
  chunks: string[];
  total: number;
  cached: string | null;
};

const bufferMap = new WeakMap<RunView, OutputBuffer>();

export type RunView = { run: CommandRun; readonly output: string; /** Earlier output was dropped from the front. */ clipped: boolean };
export type RunsState = { byId: Readonly<Record<string, RunView>>; order: readonly string[] };

export const emptyRuns: RunsState = { byId: {}, order: [] };

export type RunsAction =
  | { type: "event"; event: BridgeEvent }
  | { type: "outputBatch"; chunks: ReadonlyMap<string, string> }
  | { type: "loaded"; runs: readonly CommandRun[] }
  | { type: "tail"; run: CommandRun };

function trimBuffer(buf: OutputBuffer): void {
  if (buf.total <= OUTPUT_KEEP + OUTPUT_SLACK) return;
  let total = buf.total;
  let drop = 0;
  while (drop < buf.chunks.length) {
    const c = buf.chunks[drop];
    if (c === undefined || total - c.length < OUTPUT_KEEP) break;
    total -= c.length;
    drop += 1;
  }
  if (drop > 0) buf.chunks = buf.chunks.slice(drop);
  if (total > OUTPUT_KEEP && buf.chunks.length > 0) {
    const first = buf.chunks[0];
    if (first !== undefined) {
      const excess = total - OUTPUT_KEEP;
      buf.chunks[0] = first.slice(excess);
      total = OUTPUT_KEEP;
    }
  }
  buf.total = total;
}

function materializeOutput(buf: OutputBuffer): string {
  if (buf.cached !== null) return buf.cached;
  if (buf.chunks.length === 0) {
    buf.cached = "";
    return "";
  }
  let joined = buf.chunks.length === 1 ? (buf.chunks[0] ?? "") : buf.chunks.join("");
  if (joined.length > OUTPUT_KEEP) joined = joined.slice(joined.length - OUTPUT_KEEP);
  buf.chunks = joined ? [joined] : [];
  buf.total = joined.length;
  buf.cached = joined;
  return joined;
}

function createRunView(run: CommandRun, buf: OutputBuffer, clipped: boolean): RunView {
  const view: RunView = {
    run,
    get output() {
      return materializeOutput(buf);
    },
    clipped,
  };
  bufferMap.set(view, buf);
  return view;
}

function getBuffer(view: RunView): OutputBuffer {
  const hit = bufferMap.get(view);
  if (hit) return hit;
  const text = view.output;
  return { chunks: text ? [text] : [], total: text.length, cached: text };
}

function appendOutput(view: RunView, rawText: string): RunView {
  if (!rawText) return view;
  const clean = stripAnsi(rawText);
  if (!clean) return view;
  const prev = getBuffer(view);
  const chunks = prev.chunks.slice();
  const lastIdx = chunks.length - 1;
  const last = lastIdx >= 0 ? chunks[lastIdx] : undefined;
  if (last !== undefined && last.length + clean.length <= CHUNK_MERGE_LIMIT) {
    chunks[lastIdx] = last + clean;
  } else {
    chunks.push(clean);
  }
  const total = prev.total + clean.length;
  const buf: OutputBuffer = { chunks, total, cached: null };
  trimBuffer(buf);
  return createRunView(view.run, buf, view.clipped || total > OUTPUT_KEEP);
}

function put(state: RunsState, run: CommandRun, output?: string): RunsState {
  const known = state.byId[run.id];
  const mergedRun = known ? { ...known.run, ...run } : run;
  let view: RunView;
  if (!known) {
    const clean = output ? stripAnsi(output) : "";
    const clipped = clean.length > OUTPUT_KEEP;
    const text = clipped ? clean.slice(clean.length - OUTPUT_KEEP) : clean;
    view = createRunView(mergedRun, { chunks: text ? [text] : [], total: text.length, cached: text }, clipped);
  } else {
    const prevBuf = getBuffer(known);
    if (output !== undefined && prevBuf.total === 0) {
      const clean = stripAnsi(output);
      const clipped = clean.length > OUTPUT_KEEP;
      const text = clipped ? clean.slice(clean.length - OUTPUT_KEEP) : clean;
      view = createRunView(mergedRun, { chunks: text ? [text] : [], total: text.length, cached: text }, known.clipped || clipped);
    } else {
      view = createRunView(mergedRun, prevBuf, known.clipped);
    }
  }
  const order = known ? state.order : [run.id, ...state.order];
  return { byId: { ...state.byId, [run.id]: view }, order };
}

/** Newest first by start time, stable. */
function sorted(state: RunsState): RunsState {
  const order = [...state.order].sort((a, b) => Date.parse(state.byId[b]?.run.started_at ?? "") - Date.parse(state.byId[a]?.run.started_at ?? ""));
  return { ...state, order };
}

/** Folds `command.*` events and loaded run lists into the runs the panel shows. Output of unknown runs is not kept. */
export function runsReducer(state: RunsState, action: RunsAction): RunsState {
  switch (action.type) {
    case "loaded":
      return sorted(action.runs.reduce((s, r) => put(s, r), state));
    case "tail":
      // A tail is the end of what a run printed: it fills a run whose live output this panel never saw.
      return put(state, action.run, action.run.tail ?? "");
    case "outputBatch": {
      if (action.chunks.size === 0) return state;
      let nextById: Record<string, RunView> | null = null;
      for (const [runId, text] of action.chunks) {
        const view = (nextById ?? state.byId)[runId];
        if (!view) continue;
        const updated = appendOutput(view, text);
        if (updated === view) continue;
        nextById ??= { ...state.byId };
        nextById[runId] = updated;
      }
      return nextById ? { ...state, byId: nextById } : state;
    }
    case "event": {
      const e = action.event;
      if (e.type === "command.started") return sorted(put(state, e.run));
      if (e.type === "command.output") {
        const view = state.byId[e.run_id];
        return view ? { ...state, byId: { ...state.byId, [e.run_id]: appendOutput(view, e.text) } } : state;
      }
      if (e.type === "command.finished") {
        const view = state.byId[e.run_id];
        if (!view) return state;
        const { pid: _pid, ...rest } = view.run;
        void _pid;
        const run: CommandRun = {
          ...rest,
          status: e.status,
          exit_code: e.exit_code,
          duration_ms: e.duration_ms,
          finished_at: view.run.finished_at ?? new Date().toISOString(),
        };
        return { ...state, byId: { ...state.byId, [e.run_id]: createRunView(run, getBuffer(view), view.clipped) } };
      }
      return state;
    }
  }
}

/** Runs of one review (or of no review when `reviewId` is undefined), newest first. */
export function runsFor(state: RunsState, reviewId: string | undefined): RunView[] {
  return state.order.flatMap((id) => {
    const v = state.byId[id];
    return v && v.run.review_id === reviewId ? [v] : [];
  });
}

export const isRunning = (r: Pick<CommandRun, "status">): boolean => r.status === "running";

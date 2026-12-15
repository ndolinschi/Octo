import { useEffect } from "react";
import { runsReducer } from "../../lib/commands/runs";
import { projectRuns, runTabStatus } from "../../lib/projectRuns";
import { useLatest } from "../../lib/hooks";
import { useProject } from "../../state/project";
import { useRunsStore } from "../../state/projectRuns";
import { useWorkspace } from "../../state/workspace/WorkspaceProvider";
import { useCommandsApi } from "./useCommandsApi";

const OUTPUT_BATCH_MS = 32;

/**
 * Keeps the project's run store (`state/projectRuns`) current for as long as the project is open: the runs so far, once, then
 * `command.*` events folded as they arrive (with `command.output` bursts coalesced per frame / 32 ms). Renders nothing;
 * the top row, the run tabs and the status bar read the store.
 */
export default function ProjectRunsFeed() {
  const api = useCommandsApi();
  const store = useRunsStore();
  const { onEvent } = useProject();
  const ws = useWorkspace();
  const wsRef = useLatest(ws);
  // The run tabs' state goes to the workspace (which draws the tabs) whenever metadata changes, never on output chunks.
  useEffect(() => {
    let last = "";
    const sync = () => {
      const s = store.getMeta();
      const statuses: Record<string, "running" | "failed"> = {};
      for (const r of projectRuns(s)) {
        const name = r.name.toLowerCase();
        const status = runTabStatus(s, name);
        if (status) statuses[name] = status;
      }
      const key = JSON.stringify(statuses);
      if (key === last) return;
      last = key;
      wsRef.current.setRunStatuses(statuses);
    };
    sync();
    return store.subscribeMeta(sync);
  }, [store, wsRef]);
  useEffect(() => {
    if (!api) return;
    let alive = true;
    api.list().then(
      (runs) => alive && store.update((s) => runsReducer(s, { type: "loaded", runs })),
      () => undefined, // earlier runs are missing from the Run tabs; a new run still appears
    );
    return () => {
      alive = false;
    };
  }, [api, store]);
  useEffect(() => {
    const pending = new Map<string, string>();
    let rafId = 0;
    let timerId = 0;
    const cancelSchedule = () => {
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (timerId) {
        window.clearTimeout(timerId);
        timerId = 0;
      }
    };
    const flush = () => {
      cancelSchedule();
      if (pending.size === 0) return;
      const chunks = new Map(pending);
      pending.clear();
      store.update((s) => runsReducer(s, { type: "outputBatch", chunks }));
    };
    const schedule = () => {
      if (rafId || timerId) return;
      if (typeof requestAnimationFrame === "function" && (typeof document === "undefined" || document.visibilityState !== "hidden")) {
        rafId = requestAnimationFrame(flush);
      } else {
        timerId = window.setTimeout(flush, OUTPUT_BATCH_MS);
      }
    };
    const unsub = onEvent((event) => {
      if (event.type === "command.output") {
        const prev = pending.get(event.run_id);
        pending.set(event.run_id, prev ? prev + event.text : event.text);
        schedule();
        return;
      }
      if (event.type === "command.started" || event.type === "command.finished") {
        flush();
        store.update((s) => runsReducer(s, { type: "event", event }));
      }
    });
    return () => {
      flush();
      unsub();
    };
  }, [onEvent, store]);
  return null;
}

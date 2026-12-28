import { sessionBridge } from "@octo/agent-client";
import { Laptop } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { budgetState } from "../../lib/modelsMore";
import { modelName } from "../../lib/models";
import { settingsHref } from "../../lib/route";
import { findComputerForProject } from "../../lib/sessions/computers";
import { topModelLines } from "../../lib/usage/modelLines";
import { changedFileCount, changedText } from "../../lib/statusBar";
import { runningRuns, runningText } from "../../lib/projectRuns";
import { useRunsMetaSelector } from "../../state/projectRuns";
import { StateGlyph } from "../primitives/StateGlyph";
import { useAppBridge } from "../../state/app";
import { useHost } from "../../state/host";
import { useProject, useProjectEnv, useProjectMetaSelector } from "../../state/project";
import { useStatusSlots } from "../../state/statusSlots";
import { bindTurnChangesEvents, loadTurnChanges, subscribeTurnChanges, turnChangesEntry } from "../../state/turnChanges";
import { useOptionalWorkspace, useOptionalWorkspaceActions } from "../../state/workspace/WorkspaceProvider";
import { Glyph } from "../primitives/Glyph";
import { MiddleText } from "../primitives/MiddleText";
import { GLYPH } from "../primitives/glyphs";
import { StatusButton } from "./StatusButton";

/**
 * What the open project puts in the status bar (decision 73), portalled into the shell's row: its folder (opens Files), the
 * number of files its agents changed (opens Changes; shown only when there are some) and "$spent / $budget" when it has a
 * budget (opens Usage; amber from 80%, red at 100%). The branch is not in the project's data (only the folder picker reads
 * `.git/HEAD`), so the folder's name stands in.
 */
export function ProjectStatus() {
  const slots = useStatusSlots();
  if (!slots.start || !slots.end) return null;
  return (
    <>
      {createPortal(<Start />, slots.start)}
      {createPortal(<End />, slots.end)}
    </>
  );
}

function useChangedFiles(): number {
  const { bridge, projectId, onEvent, reload } = useProjectEnv();
  const parallel = useProjectMetaSelector((m) => m.parallel);
  const defaultId = useProjectMetaSelector((m) => m.defaultSessionId);
  const ws = useOptionalWorkspace();
  const sessionId = parallel ? (ws?.focusedSessionId ?? defaultId) : null;
  const scopedBridge = useMemo(() => (sessionId ? sessionBridge(bridge, sessionId) : bridge), [bridge, sessionId]);
  const e = turnChangesEntry(scopedBridge, projectId);
  const subscribe = useCallback((l: () => void) => subscribeTurnChanges(e, l), [e]);
  const count = useSyncExternalStore(subscribe, () => (e.data ? changedFileCount(e.data) : 0));
  useEffect(() => void loadTurnChanges(scopedBridge, projectId, e, reload), [scopedBridge, projectId, e, reload]);
  useEffect(() => bindTurnChangesEvents(e, scopedBridge, projectId, onEvent), [e, scopedBridge, projectId, onEvent]);
  return count;
}

function Start() {
  const { project } = useProject();
  const host = useHost();
  const ws = useOptionalWorkspaceActions();
  const changed = useChangedFiles();
  const computer = useMemo(
    () => (project ? findComputerForProject(host.computers, host.computerOfProject, project.id) : null),
    [host.computers, host.computerOfProject, project],
  );
  if (!project || project.id === "__bots__") return null;
  const { folders } = project;
  const first = folders[0];
  return (
    <>
      {host.computers && host.computers.length > 1 && computer && (
        <StatusButton
          className="max-w-36 min-w-0 shrink"
          title={`Connected to ${computer.name}. Manage computers.`}
          {...(host.openHostSwitcher ? { onClick: host.openHostSwitcher } : {})}
        >
          <Glyph icon={Laptop} size={14} />
          <MiddleText text={computer.name} />
        </StatusButton>
      )}
      {first && (!ws || ws.toolEnabled("files")) && (
        // One folder: its name, cut in the middle so its end stays. Several: how many ("2 folders"); a first name and "+1"
        // read as that folder alone, and the project's own name is the heading, the chip and the tab already. The tooltip
        // names each folder with its path.
        <StatusButton
          className="max-w-48 min-w-0 shrink @max-[560px]/status:hidden"
          title={`${folders.map((f) => f.path).join("\n")}\nOpen the project's files`}
          onClick={() => ws?.openTool("files")}
        >
          <Glyph icon={GLYPH.files} size={14} />
          {folders.length > 1 ? <span className="tabular-nums">{folders.length} folders</span> : <MiddleText text={first.label} />}
        </StatusButton>
      )}
      {changed > 0 && (!ws || ws.toolEnabled("changes")) && (
        <StatusButton
          aria-label={changedText(changed)}
          title="What the agents changed in this project, all requests together. Open Changes."
          onClick={() => ws?.openTool("changes")}
        >
          <Glyph icon={GLYPH.changes} size={14} />
          <span className="@max-[560px]/status:hidden">{changedText(changed)}</span>
          <span className="hidden @max-[560px]/status:inline">{changed}</span>
        </StatusButton>
      )}
    </>
  );
}

function End() {
  const { project } = useProject();
  const ws = useOptionalWorkspaceActions();
  const budget = project ? budgetState(project.spent_usd, project.budget_usd) : null;
  const running = useRunsMetaSelector((s) => runningRuns(s).length);
  const text = runningText(running);
  return (
    <>
      {text && (!ws || ws.toolEnabled("processes")) && (
        <StatusButton data-running-commands title="Project processes are running. Open Processes." onClick={() => ws?.openTool("processes")}>
          <StateGlyph state="working" />
          {text}
        </StatusButton>
      )}
      {budget && <Budget budget={budget} spent={project?.spent_usd ?? null} />}
    </>
  );
}

function Budget({ budget, spent }: { budget: NonNullable<ReturnType<typeof budgetState>>; spent: number | null }) {
  const ws = useOptionalWorkspaceActions();
  const bridge = useAppBridge();
  const { projectId } = useProjectEnv();
  // Decision 86 d: the tooltip adds the project's top models by tokens, read on the first hover or focus (and again once the spend changed).
  const [usage, setUsage] = useState<{ projectId: string; lines: string[] } | null>(null);
  const readAt = useRef<{ projectId: string; spent: number | null } | null>(null);
  const read = useCallback(() => {
    if (readAt.current?.projectId === projectId && readAt.current.spent === spent) return;
    readAt.current = { projectId, spent };
    bridge.getUsage({ group: "model", project: projectId }).then(
      (report) => {
        if (readAt.current?.projectId !== projectId || readAt.current.spent !== spent) return;
        setUsage({ projectId, lines: topModelLines(report.buckets, (id) => modelName(id)) });
      },
      () => {
        if (readAt.current?.projectId === projectId && readAt.current.spent === spent) readAt.current = null;
      },
    );
  }, [bridge, projectId, spent]);
  const lines = usage?.projectId === projectId ? usage.lines : [];
  const usageEnabled = Boolean(ws?.toolEnabled("usage"));
  const actionText = usageEnabled ? "Open Usage." : "Open Usage settings.";
  const base = `${budget.reached ? "Project budget reached. Raise it in project settings to continue. " : ""}Spent ${budget.text} of the project's budget. ${actionText}`;
  return (
    <StatusButton
      data-budget
      className="tabular-nums"
      {...(budget.tone === "err" || budget.tone === "warn" ? { warning: budget.tone } : {})}
      // B40: one line each (the tooltip layer breaks on "\n"): the sentence, then the top models under a caption.
      title={lines.length ? `${base}\nMost tokens:\n${lines.join("\n")}` : base}
      onMouseEnter={read}
      onFocus={read}
      onClick={() => {
        if (usageEnabled) ws?.openTool("usage");
        else {
          try {
            window.sessionStorage.setItem("octo:settings-focus", "budget");
          } catch {
            // Storage may be unavailable; hash navigation still opens Usage settings.
          }
          window.location.hash = settingsHref("usage");
        }
      }}
    >
      <span className="sr-only">Budget: </span>
      {budget.reached ? `Budget reached · ${budget.text}` : budget.text}
    </StatusButton>
  );
}

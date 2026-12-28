import type { ProjectSummary } from "@octo/agent-client";
import { ArrowUp, FolderGit2 } from "lucide-react";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { stashCrossProjectDraft } from "../../lib/draftHandoff";
import { focusSoon, visibleComposer } from "../../lib/focus";
import { errorMessage } from "../../lib/format";
import { runNewSession } from "../../lib/newSession";
import { deviceMay } from "../../lib/remoteDevice";
import { navigate } from "../../lib/route";
import { useActivity } from "../../state/activity";
import { useApp } from "../../state/app";
import { useHost } from "../../state/host";
import { Chip } from "../primitives/Chip";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";

const ProjectSelectorPopover = lazy(() => import("../shared/ProjectSelectorPopover").then((m) => ({ default: m.ProjectSelectorPopover })));

/** What was typed and where it goes, kept while the person looks at something else (until the app reloads). */
const kept: { text: string; projectId: string | null } = { text: "", projectId: null };

/**
 * Home's answer to "What should we work on?": the text goes to a NEW session of the chosen project (the one changed last until
 * another is picked) and that session opens. Attachments, mentions and the model are the session's own composer's; the project's
 * defaults apply here. Nothing is lost on a refusal: the text stays, or waits in the new session's box.
 */
export function HomeComposer({ projects }: { projects: ProjectSummary[] | null }) {
  const { bridge, health } = useApp();
  const activity = useActivity();
  const device = useHost().remoteDevice;
  const field = useRef<HTMLTextAreaElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const [text, setText] = useState(kept.text);
  const [picked, setPicked] = useState(kept.projectId);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const recent = useMemo(() => [...(projects ?? [])].sort((a, b) => b.updated_at.localeCompare(a.updated_at)), [projects]);
  const project = recent.find((p) => p.id === picked) ?? recent[0];
  if (projects?.length === 0 || !deviceMay(device, "send")) return null;

  const edit = (value: string) => {
    kept.text = value;
    setText(value);
  };
  const ready = project !== undefined && health === "online" && !busy && text.trim() !== "";
  const start = async () => {
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    const out = await runNewSession(
      { create: (input) => bridge.createSession(project.id, input), send: (sid, body) => bridge.sendSessionMessage(project.id, sid, body) },
      text,
    );
    setBusy(false);
    if (out.kind === "create-failed") {
      setProblem(`The session was not created: ${errorMessage(out.error).replace(/\.$/, "")}. Your text is still here; try again.`);
      return;
    }
    if (out.kind === "send-failed") stashCrossProjectDraft(project.id, out.sessionId, text);
    edit("");
    activity.refreshSessions();
    navigate(project.id, null, out.sessionId);
    focusSoon(visibleComposer, { timeout: 3000 });
  };

  return (
    <form
      data-home-composer
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
      className="flex flex-col gap-2"
    >
      <div className="octo-composer flex flex-col">
        <textarea
          ref={field}
          aria-labelledby="home-title"
          aria-keyshortcuts="Enter Shift+Enter"
          rows={2}
          value={text}
          readOnly={busy}
          placeholder="Describe a task…"
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void start();
          }}
          className="octo-composer-input field-sizing-content max-h-56 w-full resize-none overflow-y-auto overscroll-contain bg-transparent px-3 pt-3 wrap-anywhere text-fg placeholder:text-placeholder focus:outline-none focus-visible:shadow-none"
        />
        <div className="box-content flex h-7 min-w-0 items-center gap-1 px-1.5 pt-2 pb-2 phone:h-11 phone:pt-1 phone:pb-1.5">
          <Chip
            ref={chip}
            icon={FolderGit2}
            name="Project"
            label={project?.name ?? "Loading projects…"}
            tip={project && `Starts in ${project.name}. Pick another project.`}
            cut="end"
            aria-haspopup="dialog"
            open={picking}
            disabled={!project || busy}
            onClick={() => setPicking((v) => !v)}
            className="shrink"
          />
          <span className="ml-auto">
            <IconButton
              icon={ArrowUp}
              label={health === "online" ? "Start a session (Enter)" : "Octo is offline"}
              round
              type="submit"
              variant={ready ? "primary" : "quiet"}
              disabled={!ready}
              className={ready ? undefined : "bg-seg-track text-fg-3"}
            />
          </span>
        </div>
      </div>
      {problem && <Notice tone="error">{problem}</Notice>}
      {picking && project && (
        <Suspense fallback={null}>
          <ProjectSelectorPopover
            anchor={chip}
            projects={recent}
            currentId={project.id}
            onSelect={(id) => {
              kept.projectId = id;
              setPicked(id);
              // Back to the text: the closing popup would hand focus to its chip.
              window.requestAnimationFrame(() => field.current?.focus());
            }}
            onClose={() => setPicking(false)}
          />
        </Suspense>
      )}
    </form>
  );
}

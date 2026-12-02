import type { ProjectSummary } from "@octo/agent-client";
import { Ellipsis } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useReadable } from "../../lib/errors/useReadable";
import type { OrchestratorState } from "../../lib/orchestrator";
import { projectRowLines } from "../../lib/orchestratorMore";
import { usePhone } from "../../lib/phone";
import { hrefFor } from "../../lib/route";
import { isPending } from "../../state/orchestrators";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Skeleton } from "../primitives/Skeleton";
import { OrchestratorGlyph } from "../primitives/statusMore";

/**
 * A project row (decision 23: the sidebar lists projects, each one an orchestrator at work). Polish step 2 (F1): every row is
 * ONE 32px line (40 under touch) — the state glyph, the name, a right-aligned meta that says the one thing worth saying
 * (`projectRowLines`: "1h", "2 agents", "new"). The whole sentence ("Failed: GitHub Copilot is not logged in", "Working, 2
 * agents") is in the tooltip and the accessible name. Decision 91k: the words are never toned; the glyph carries the tone
 * (idle is a quiet dot, F2). An empty meta gives its room to the name; the 24px column comes back while the sessions chevron
 * shows there (`SidebarSessions`: hover, focus, open, touch), so the chevron never covers the name's ellipsis, and a row without
 * the chevron lets a short meta take only its own width (`styles.css`, cross-part leftovers b). Requests are not listed here:
 * they live in the conversation's turn rail and in the palette.
 */
export function ProjectItem(props: {
  project: ProjectSummary;
  active: boolean;
  unseen: boolean;
  state: OrchestratorState;
  now: number;
  onPick(): void;
  onMenu?(e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>): void;
}) {
  const { project, active, state } = props;
  const phone = usePhone();
  const error = useReadable(state.kind === "needs" ? state.error : null);
  const { meta, full } = projectRowLines(state, props.now, project.updated_at);
  const unseen = props.unseen && !active;
  const sentence = `${unseen && state.kind === "idle" ? "New activity" : full}${error ? `: ${error}` : ""}`;
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Shift+F10 / ContextMenu on the row's focusable link opens the project menu
    <li
      data-project-row
      {...(props.onMenu ? { "data-tree-row": "" } : {})}
      className="group/p relative"
      onContextMenu={props.onMenu}
      onKeyDown={
        props.onMenu
          ? (e) => {
              if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
                e.stopPropagation();
                props.onMenu?.(e);
              }
            }
          : undefined
      }
    >
      <ListRow
        href={hrefFor(project.id)}
        selected={active}
        {...(props.onMenu ? { "aria-haspopup": "menu" as const } : {})}
        // The tooltip is the name, and for a failed turn the name and why (as before): the spacing audit finds a project row by
        // this title, so the other states' sentence is in the accessible name only (see the hand-back of polish step 2).
        tip={error ? `${project.name}: ${error}` : project.name}
        onClick={props.onPick}
        size="md"
        leading={isPending(state) ? <Skeleton shape="circle" className="size-3" /> : <OrchestratorGlyph state={state.kind} unseen={unseen} />}
        title={
          <>
            {project.name}
            <span className="sr-only">, {sentence}</span>
          </>
        }
        meta={
          <span
            aria-hidden
            data-meta
            data-project-meta
            {...(props.onMenu ? { "data-tree-meta": "" } : {})}
            className="inline-block min-w-6 text-right tabular-nums"
          >
            {meta}
          </span>
        }
      />
      {props.onMenu && (
        <span data-tree-actions role="none" className="absolute top-1 right-1 touch:top-2">
          <IconButton
            icon={Ellipsis}
            size={phone ? "lg" : "xs"}
            tabIndex={-1}
            aria-hidden="true"
            label={`Actions for ${project.name}`}
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              props.onMenu?.(e);
            }}
          />
        </span>
      )}
    </li>
  );
}

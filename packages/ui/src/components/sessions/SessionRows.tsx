import type { ProjectSession } from "@octo/agent-client";
import { useEffect, useRef, type KeyboardEvent } from "react";
import { agentWaiting, WAIT_TEXT } from "../../lib/agentWaiting";
import { agentDuration } from "../../lib/duration";
import { formatDuration } from "../../lib/format";
import { useRowKeys } from "../../lib/hooksMore";
import { roleText } from "../../lib/orchestrator";
import { agentActivity } from "../../lib/orchestratorMore";
import { useRovingRows } from "../../lib/rovingRows";
import { archiveSessionCleanly, canArchiveSession } from "../../lib/sessions/deleteSession";
import { canMoveToWorktree, sessionRow, type AgentRowMeta, type SessionNode } from "../../lib/sessions/model";
import { useApp } from "../../state/app";
import { useModelNames } from "../../state/modelNames";
import { useProject } from "../../state/project";
import { IconMenu } from "../primitives/IconMenu";
import { ListRow } from "../primitives/ListRow";
import type { MenuItem } from "../primitives/Menu";
import { StateGlyph } from "../primitives/StateGlyph";
import { RowLine } from "./parts";

/**
 * The rows of the Sessions list, Memory's anatomy: state glyph, title, a dim "Nov 12 · 5 exchanges · Opus 5.5" and at its right
 * "current" or the last activity. A main session with agent sessions opens under itself (`aria-expanded`; one open at a time,
 * →/← open and close, ← on an agent row goes to its main session); agent rows sit one step in.
 */
export function SessionRows(props: {
  nodes: readonly SessionNode[];
  selected: string | null;
  open: string | null;
  /** Every node with agents shows them (the Working filter exists to show them). */
  openAll: boolean;
  now: number;
  onChoose(session: ProjectSession): void;
  /** →/← on a main row: open or close it without choosing it (a choice would open the detail in a one-column pane). */
  onToggle(session: ProjectSession): void;
  /** The "⋯" of a row: Resume, Archive and Delete. Without it rows only reserve the room. */
  menu?: {
    list: readonly ProjectSession[];
    /** "Open": a main session's conversation (decision 96). */
    onResume(session: ProjectSession): void;
    /** @deprecated No longer rendered; kept optional for caller compatibility. */
    onMakeDefault?(session: ProjectSession): void;
    onMoveToWorktree?(session: ProjectSession): void;
    onArchive(session: ProjectSession, archived: boolean): void;
    onDelete(session: ProjectSession): void;
  };
}) {
  const { bridge } = useApp();
  const { name } = useModelNames();
  const { projectId, state, applySession } = useProject();
  // 11g: one Tab stop for the list (↑/↓/Home/End between rows); a row's "⋯" is the pointer's way, Shift+F10 the keyboard's.
  const list = useRef<HTMLUListElement>(null);
  useRowKeys(list);
  useRovingRows(list);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const apply = () => {
      for (const b of el.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')) if (b.tabIndex !== -1) b.tabIndex = -1;
    };
    apply();
    const mo = new MutationObserver(apply);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);
  const rows = (s: ProjectSession, expanded?: boolean) => {
    let agentMeta: AgentRowMeta | undefined;
    if (s.kind === "agent" && s.agent_id) {
      const a = state.agents[s.agent_id];
      if (a) {
        const running = a.status === "running";
        const wait = running ? agentWaiting(state, a.id) : null;
        const duration = running ? agentDuration(a, props.now) : null;
        agentMeta = {
          role: roleText(a.role),
          statusText: wait ? WAIT_TEXT[wait] : running ? agentActivity(state, a.id) : undefined,
          glyph: wait ? "needs" : running ? "working" : undefined,
          tail: duration !== null ? formatDuration(duration) : undefined,
        };
      }
    }
    const r = sessionRow(s, props.now, name, agentMeta);
    const menu = props.menu;
    const items: MenuItem[] = [];
    if (menu) {
      if (s.kind === "main") items.push({ id: "open", label: "Open", run: () => menu.onResume(s) });
      if (menu.onMoveToWorktree && canMoveToWorktree(s)) {
        const move = menu.onMoveToWorktree;
        items.push({ id: "worktree", label: "Move to worktree…", run: () => move(s) });
      }
      if (s.archived || canArchiveSession(s, menu.list)) {
        items.push({
          id: "archive",
          label: s.archived ? "Unarchive" : "Archive",
          run: () => {
            if (!s.archived && bridge.patchSession) {
              void archiveSessionCleanly(bridge, projectId, s, menu.list).then(
                (res) => {
                  if (res.replacementId) applySession({ kind: "current", id: res.replacementId, previous: s.id });
                  applySession({ kind: "upsert", session: res.session });
                },
                () => undefined,
              );
              return;
            }
            menu.onArchive(s, !s.archived);
          },
        });
      }
      items.push({ id: "delete", label: "Delete", run: () => menu.onDelete(s) });
    }
    return (
      <ListRow
        size="md"
        selected={s.id === props.selected}
        leading={<StateGlyph state={r.glyph} />}
        title={
          <>
            <span className="sr-only">{r.state}: </span>
            {r.title}
          </>
        }
        description={<RowLine end={r.tail}>{r.description}</RowLine>}
        tip={r.title}
        {...(expanded === undefined ? {} : { expanded })}
        onClick={() => props.onChoose(s)}
        trailing={items.length > 0 ? <IconMenu label={`Actions for ${r.title}`} size="xs" items={items} /> : undefined}
      />
    );
  };
  return (
    <ul ref={list} aria-label="Sessions" className="flex flex-col gap-1.5">
      {props.nodes.map((n) => {
        const expandable = n.children.length > 0;
        const shown = expandable && (props.openAll || props.open === n.session.id);
        return (
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- →/← on the main row open and close it; the row's button is the focusable element
          <li key={n.session.id} data-session={n.session.id} onKeyDown={(e) => keys(e, n, props.open === n.session.id, props.onToggle)}>
            {rows(n.session, expandable ? shown : undefined)}
            {shown && (
              <ul aria-label={`Agents of ${n.session.title}`} className="flex flex-col gap-1.5 pt-1 pl-6">
                {n.children.map((c) => (
                  <li key={c.id} data-session={c.id}>
                    {rows(c)}
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Right opens a closed main row and Left closes an open one (a click on a row also chooses it; the keys only fold or unfold it).
 * Left on an agent row moves focus to its main row.
 */
function keys(e: KeyboardEvent<HTMLElement>, n: SessionNode, open: boolean, toggle: (s: ProjectSession) => void) {
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (target && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
    // The row's own menu: the "⋯" beside the focused row's button.
    const trigger = target.closest("[data-row]")?.parentElement?.querySelector<HTMLElement>('[aria-haspopup="menu"]');
    if (!trigger) return;
    e.preventDefault();
    e.stopPropagation();
    trigger.click();
    return;
  }
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const first = e.currentTarget.querySelector<HTMLElement>("[data-row]");
  if (!target || !first) return;
  if (target === first && n.children.length > 0) {
    if ((e.key === "ArrowRight") === open) return;
    e.preventDefault();
    toggle(n.session);
  } else if (target !== first && e.key === "ArrowLeft") {
    e.preventDefault();
    first.focus();
  }
}

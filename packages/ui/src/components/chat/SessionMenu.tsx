import { Suspense, lazy, useEffect, useState, type RefObject } from "react";
import { Presence } from "../primitives/Presence";

const Menu = lazy(() => import("../primitives/Menu").then((m) => ({ default: m.Menu })));

/** Decision 96: which main session the composer sends to (its title; "default" when it is the project's default one). */
export type ComposerSession = {
  title: string;
  isDefault: boolean;
  branch?: string | null | undefined;
  /** @deprecated No longer rendered; kept optional for type compatibility with Composer. */
  onMakeDefault?: (() => void) | undefined;
  onMoveToWorktree?: (() => void) | undefined;
  onShowAll?: (() => void) | undefined;
};

/**
 * The session the composer sends to, opened from the "+" menu's "Session" entry (it was a chip of the control row): its menu moves
 * the session into a git worktree and leads to the project's sessions.
 */
export function SessionMenu(props: { anchor: RefObject<HTMLElement | null>; session: ComposerSession; onClose(): void }) {
  const [open, setOpen] = useState(true);
  const { onClose, session } = props;
  const move = session.onMoveToWorktree;
  const showAll = session.onShowAll;
  const items = [
    ...(move ? [{ id: "worktree", label: "Move to worktree…", run: move }] : []),
    ...(showAll ? [{ id: "all", label: "All sessions…", run: showAll }] : []),
  ];
  const hasItems = items.length > 0;
  useEffect(() => {
    if (!open || !hasItems) onClose();
  }, [open, hasItems, onClose]);
  if (!hasItems) return null;
  const r = props.anchor.current?.getBoundingClientRect();
  return (
    <Presence show={open}>
      {open && (
        <Suspense fallback={null}>
          <Menu label="Session" x={r ? r.left : 0} y={r ? r.top - 4 : 0} above onClose={() => setOpen(false)} items={items} />
        </Suspense>
      )}
    </Presence>
  );
}

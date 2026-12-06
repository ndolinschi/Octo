import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { changesFocus, changesFocusForSession, clearChangesFocus, subscribeChangesFocus } from "../../lib/changesFocus";
import { useLatest } from "../../lib/hooks";
import { useOptionalComments } from "../../state/comments";
import { useOptionalCode } from "../../state/code";
import { useSessionScope } from "../../state/session";
import type { TabId } from "../../state/workspace/layout";
import { useFloatingHere } from "../../state/workspace/useFloatingHere";
import type { FloatingSlot } from "../files/FileView";
import { Button } from "../primitives/Button";
import { PanelPurpose } from "../shared/PanelPurpose";
import { ChangesTab } from "../v7/ChangesTab";

const loadMonaco = () => import("../files/monaco");

/** The Changes tab with what only the dock can do: open a file in the editor, send a line comment to the composer, show the request the conversation asked for. */
export function ChangesPane({ tab, floatingComposer }: { tab: TabId; floatingComposer?: FloatingSlot }) {
  const code = useOptionalCode();
  const comments = useOptionalComments();
  const scope = useSessionScope();
  const floating = useFloatingHere(tab);
  const rawFocus = useSyncExternalStore(subscribeChangesFocus, changesFocus);
  const focus = changesFocusForSession(rawFocus, scope?.sessionId);
  const mark = useRef<HTMLSpanElement>(null);
  const latest = useLatest(rawFocus);
  // Tabs stay mounted while hidden. The chat sets a focus and then opens the tab, so the pane shows with a newer focus;
  // any other way of showing it (palette, status bar) finds the one it left behind and drops it.
  useEffect(() => {
    const el = mark.current;
    if (!el) return;
    let leftWith: number | null | undefined;
    const io = new IntersectionObserver((entries) => {
      const visible = entries.some((e) => e.isIntersecting);
      const now = latest.current;
      if (!visible) leftWith = now?.seq ?? null;
      else if (leftWith !== undefined && now?.seq === leftWith) clearChangesFocus();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [latest]);
  const dockProps = useMemo(
    () => ({
      ...(focus?.folder !== undefined && focus.path !== undefined ? { focusFile: { folder: focus.folder, path: focus.path, seq: focus.seq } } : {}),
      ...(code ? { onOpenFile: (folder: string, path: string, line?: number) => code.openFile(folder, path, line ? { line } : undefined) } : {}),
      ...(comments
        ? {
            onAddComment: (c: { folder: string; path: string; start: number; end: number; text: string }) => void comments.add(c),
            commentsFor: (folder: string, path: string) => comments.forFile(folder, path),
          }
        : {}),
    }),
    [focus, code, comments],
  );
  return (
    <section data-panel="changes" aria-label="Changes" className="flex h-full min-h-0 flex-col">
      {focus && (
        <div data-panel-bar className="shrink-0 shadow-[inset_0_-1px_0_var(--octo-line)]">
          <header data-panel-header className="flex h-ctl-lg shrink-0 items-center gap-2 px-pane">
            <div data-panel-lead className="flex min-w-0 items-center gap-1">
              <PanelPurpose tool="changes" />
            </div>
            <span className="flex min-w-0 flex-1 items-baseline">
              <span className="shrink-0 px-1 text-xs text-fg-3 tabular-nums">Showing one request</span>
            </span>
            <div data-panel-actions className="ml-auto flex shrink-0 items-center gap-1">
              <Button variant="quiet" size="sm" onClick={clearChangesFocus}>
                Show all
              </Button>
            </div>
          </header>
        </div>
      )}
      <div data-panel-body className="relative min-h-0 flex-1">
        <span ref={mark} aria-hidden className="block h-0 w-0" />
        <ChangesTab
          loadMonaco={loadMonaco}
          focusTurn={focus ? focus.turnId : null}
          focusSeq={focus?.seq ?? 0}
          onShowAll={clearChangesFocus}
          hideFocusBar
          purpose={focus ? undefined : <PanelPurpose tool="changes" />}
          floatingComposer={floating ? floatingComposer : undefined}
          {...dockProps}
        />
      </div>
    </section>
  );
}

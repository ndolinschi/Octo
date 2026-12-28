import { useMemo } from "react";
import { connectionText, waitingText, workingCount, workingText } from "../../lib/statusBar";
import { PREFS, sidebarViewCodec, usePref } from "../../lib/storage";
import { needsYouCount, workingSessions } from "../../lib/triage";
import { useApp } from "../../state/app";
import { useBotsNeedingYou } from "../../state/botTabs";
import { useHost } from "../../state/host";
import { useOrchestrators } from "../../state/orchestrators";
import { useSessionIndex } from "../../state/sessionIndex";
import { navigate } from "../../lib/route";
import { Spinner } from "../primitives/Status";
import { StateGlyph } from "../primitives/StateGlyph";
import { RemoteIndicator } from "./RemoteIndicator";
import { StatusButton } from "./StatusButton";

/**
 * Decision 73: one quiet 24px row at the bottom of the window, at most five items, each a button. The open project fills the
 * left end (its folder, its changed files) and the budget (`ProjectStatus`); this row itself shows what needs the person and
 * the sessions at work (both open Home, which lists them) and the connection, only when it is not fine. Nothing moves unless something is
 * in progress (decision 76): the one glyph that turns is the working item's. Hidden below 600px of window height.
 */
export function StatusBar(props: { home: boolean; startRef(el: HTMLElement | null): void; endRef(el: HTMLElement | null): void }) {
  const { projects, health, retry, cause } = useApp();
  const host = useHost();
  const index = useSessionIndex(projects);
  const bots = useBotsNeedingYou().length;
  // Each view counts what its Home tile does: the "Projects" view its projects' orchestrators, else sessions.
  const byProjects = usePref(PREFS.sidebarView, sidebarViewCodec) === "projects";
  const orchestrators = useOrchestrators(byProjects ? projects : null);
  // Nothing until the sessions are read: a count of projects would jump to the count of sessions a moment later.
  const needs = useMemo(() => {
    if (byProjects) return [...orchestrators.values()].filter((s) => s.kind === "needs").length;
    return index.loaded ? needsYouCount(index.all, projects ?? []) : 0;
  }, [byProjects, orchestrators, index, projects]);
  const working = useMemo(() => {
    if (byProjects) return workingText(workingCount(projects), "project");
    return index.loaded ? workingText(workingSessions(index.all), "session") : null;
  }, [byProjects, index, projects]);
  // Home lists them itself (its tiles): the items would only repeat it.
  const waiting = props.home ? null : waitingText(needs + bots);
  const connection = connectionText(health, cause);
  return (
    <footer
      aria-label="Status"
      data-status-bar
      // Polish step 2 (F4): the first item's glyph starts on the sidebar's glyph column (24 = 16 here + the button's 8), the last
      // item's text ends on the panel's right edge (the button's 8px inset is the gutter); one size (12px), one colour.
      className="flex h-ctl-sm shrink-0 items-center gap-4 overflow-hidden pr-2 pl-4 text-xs text-fg-2 touch:h-ctl-lg [@media(max-height:599px)]:hidden"
    >
      <div
        ref={props.startRef}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden empty:hidden [&>[data-status-item]]:min-w-0 [&>[data-status-item]]:overflow-hidden"
      />
      <div className="ml-auto flex min-w-0 shrink items-center gap-1">
        {waiting && (
          <StatusButton className="min-w-0 shrink overflow-hidden" title="Waiting for you. Show Home." onClick={() => navigate(null)}>
            <StateGlyph state="needs" />
            <span className="truncate">{waiting}</span>
          </StatusButton>
        )}
        {working && !props.home && (
          <StatusButton className="min-w-0 shrink overflow-hidden" title="Agents are working. Show Home." onClick={() => navigate(null)}>
            <StateGlyph state="working" />
            <span className="truncate">{working}</span>
          </StatusButton>
        )}
        <div ref={props.endRef} className="flex shrink-0 items-center gap-1 empty:hidden" />
        <RemoteIndicator />
        {host.openLocalDrawer && (
          <StatusButton className="shrink-0" title="Local scratchpad and offline prompt queue (⌘⇧L)" onClick={host.openLocalDrawer}>
            Local
          </StatusButton>
        )}
        {host.openHostSwitcher && (
          <StatusButton className="shrink-0" title={host.computers ? "Manage connected computers" : "Switch or pair laptop"} onClick={host.openHostSwitcher}>
            {host.computers ? (host.computers.length > 1 ? `${host.computers.length} computers` : (host.computers[0]?.name ?? "Computers")) : "Laptops"}
          </StatusButton>
        )}
        {connection && (
          <StatusButton className="shrink-0" title={connection.hint} onClick={retry} disabled={health === "checking"}>
            {health === "checking" ? <Spinner size="xs" /> : <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-err" />}
            {connection.text}
          </StatusButton>
        )}
      </div>
    </footer>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { cn } from "../../lib/cn";
import { useNow, useScrollFade } from "../../lib/hooks";
import type { GlyphState } from "../../lib/stateGlyph";
import { STREAK_BAND } from "../../lib/streakPresets";
import { sessionTriageOf, TRIAGE_LABEL, TRIAGE_ORDER, triageOf, type Triage } from "../../lib/triage";
import { PREFS, sidebarViewCodec, usePref } from "../../lib/storage";
import { useSessionIndex } from "../../state/sessionIndex";
import type { SessionItem } from "./HomeProjects";
import { useApp } from "../../state/app";
import { useBotsNeedingYou } from "../../state/botTabs";
import { Button } from "../primitives/Button";
import { StateGlyph } from "../primitives/StateGlyph";
import { StreakLayer } from "../primitives/StreakLayer";
import { TeamCard } from "./HomeCards";
import { HomeComposer } from "./HomeComposer";
import { Projects } from "./HomeProjects";
import { STILL } from "./still";
import { useOverview } from "./useOverview";

/**
 * Home (`#/`, decisions 22, 23, 75, 91a): projects and their orchestrators, not requests. The streak is a band at the top
 * (a spacer of its height keeps the content out of it), then the title with a composer that answers it (a new session in the
 * chosen project), the state filters, the project list (needs you, working, then the rest) and "Agents at work" while an agent runs. Nothing here only reports a number
 * (decision 75); numbers live in Usage.
 */
export function Home({ onNewProject, unseen }: { onNewProject(): void; unseen: Set<string> }) {
  const { theme, backdrop } = useApp();
  // 11d: the window's title names the screen.
  useEffect(() => {
    document.title = "Home · Octo";
  }, []);
  const data = useOverview();
  const scroller = useRef<HTMLDivElement>(null);
  useScrollFade(scroller, "y");
  const now = useNow(true, CLOCK_MINUTE_MS);
  const [filter, setFilter] = useState<Triage | null>(null);
  // Decision 96 (criterion 36): needs you, working and ready to review list sessions with their project; Idle lists the projects
  // with nothing in those groups. In the "Projects" sidebar view Home stays as it was (projects only).
  const index = useSessionIndex(data.projects);
  const byProjects = usePref(PREFS.sidebarView, sidebarViewCodec) === "projects";
  const sessions = useMemo<SessionItem[] | null>(() => {
    if (byProjects || !index.loaded || index.all.length === 0) return null;
    const newest = new Map<string, string>();
    for (const s of index.all) if (!s.archived && !newest.has(s.project_id)) newest.set(s.project_id, s.id);
    return index.all
      .filter((s) => !s.archived)
      .map((s) => ({ session: s, triage: sessionTriageOf(s, unseen.has(s.project_id), newest.get(s.project_id) === s.id) }))
      .filter((x) => x.triage !== "idle");
  }, [byProjects, index, unseen]);
  const triaged = useMemo(
    () =>
      (data.projects ?? []).flatMap((p) => {
        const s = data.orchestrators.get(p.id) ?? ({ kind: "idle", at: p.updated_at } as const);
        // With sessions, a project shows as a row only when none of its sessions is in another group (preserving needs-you/unavailable projects in Needs).
        if (sessions) {
          if (sessions.some((x) => x.session.project_id === p.id)) return [];
          return [{ project: p, state: s, triage: s.kind === "needs" ? ("needs" as const) : ("idle" as const) }];
        }
        return [{ project: p, state: s, triage: triageOf(s, unseen.has(p.id)) }];
      }),
    [data.projects, data.orchestrators, unseen, sessions],
  );
  const bots = useBotsNeedingYou();
  const count = data.projects?.length ?? 0;
  // A bot that waits is a session too, so the headline adds up with the tiles.
  const active = sessions ? sessions.length + bots.length : 0;
  return (
    // Decision 50: the streak is fixed to the panel (outside the scroller); only the content scrolls, never rubber-bands.
    <section aria-labelledby="home-title" data-home className="@container/home relative flex h-full flex-col overflow-hidden">
      {backdrop !== "off" && <StreakLayer preset={STREAK_BAND} theme={theme} mono={backdrop === "mono"} />}
      <div aria-hidden className={cn("shrink-0", backdrop === "off" ? "h-6" : "h-(--octo-band-h)")} />
      {/* The ends fade while there is more; `scroll-py-6` keeps a row the arrows bring into view clear of the 24px fade. */}
      <div
        ref={scroller}
        data-home-scroll
        data-start-scroll
        className="relative min-h-0 flex-1 scroll-py-6 overflow-x-hidden overflow-y-auto overscroll-none fade-y"
      >
        <div className="mx-auto flex w-full max-w-home flex-col gap-6 px-6 pt-2 pb-8 max-sm:px-4">
          <div className="flex flex-col gap-6">
            {/* Decision 28: one sentence in two tones — the lead-in muted, the statement in fg. */}
            {/* Decision 101: the title stands on the column's own edge, the cards' outer edge. */}
            <h1 id="home-title" data-page-title tabIndex={-1} className="flex flex-col gap-1 text-display text-fg focus-visible:shadow-none">
              {count > 0 && (
                <span className="octo-lead text-sm font-normal tracking-normal tabular-nums">
                  {count === 1 ? "1 project" : `${count} projects`}
                  {active > 0 ? ` · ${active} active ${active === 1 ? "session" : "sessions"}` : ""}
                </span>
              )}
              What should we work on?
            </h1>
            <HomeComposer projects={data.projects} />
          </div>
          <div className="flex flex-col gap-3">
            <TriageRow
              items={[...triaged, ...(sessions ?? []), ...bots.map(() => ({ triage: "needs" as const }))]}
              bySession={sessions !== null}
              loading={data.projects === null}
              value={filter}
              onChange={setFilter}
            />
            <Projects items={triaged} sessions={sessions} bots={bots} data={data} now={now} filter={filter} onNewProject={onNewProject} />
          </div>
          <TeamCard projects={data.projects} agents={data.agents} />
        </div>
      </div>
    </section>
  );
}

const TRIAGE_GLYPH: Record<Triage, GlyphState> = { needs: "needs", working: "working", review: "unseen", idle: "idle" };

/**
 * Decision 26's triage row: four quiet buttons over the list — Needs you, Working, Ready to review, Idle — with their counts,
 * each a toggle that filters the list (one at a time; again to clear). An empty one stays, dim. The glyphs are still
 * (decision 76): a filter counts, it is not itself working. With sessions (`bySession`) the first three count sessions and
 * Idle counts projects, so that one says so; else all four count projects.
 */
function TriageRow(props: { items: { triage: Triage }[]; bySession: boolean; loading: boolean; value: Triage | null; onChange(t: Triage | null): void }) {
  return (
    <div
      role="group"
      aria-label={props.bySession ? "Filter sessions by state" : "Filter projects by state"}
      className="flex flex-wrap items-center gap-1 px-2 phone:-mx-4 phone:flex-nowrap phone:overflow-x-auto phone:px-6 phone:*:shrink-0"
    >
      {TRIAGE_ORDER.map((t) => {
        const n = props.items.filter((x) => x.triage === t).length;
        const on = props.value === t;
        const quiet = props.loading || n === 0;
        const label = t === "idle" && props.bySession ? "Idle projects" : TRIAGE_LABEL[t];
        return (
          <Button
            key={t}
            data-triage={t}
            variant="quiet"
            size="sm"
            aria-pressed={on}
            onClick={() => props.onChange(on ? null : t)}
            className={cn("max-w-full min-w-0 gap-2", on ? "bg-active text-fg" : quiet && "text-fg-3")}
          >
            <StateGlyph state={TRIAGE_GLYPH[t]} size={14} box={16} quiet={quiet} className={STILL} />
            <span className="min-w-0 truncate">{label}</span>
            <span className="text-fg-3 tabular-nums">{props.loading ? "–" : n}</span>
          </Button>
        );
      })}
    </div>
  );
}

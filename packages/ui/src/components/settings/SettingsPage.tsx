import { ArrowLeft, ChevronRight } from "lucide-react";
import { usePhone } from "../../lib/phone";
import { ON_YOUR_COMPUTER, sectionLocked } from "../../lib/remoteDevice";
import { useHost } from "../../state/host";
import { Notice } from "../primitives/Notice";
import { Glyph } from "../primitives/Glyph";
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useEscape } from "../../lib/hooks";
import { useRowKeys } from "../../lib/hooksMore";
import { cn } from "../../lib/cn";
import { settingsHref } from "../../lib/route";
import { openShortcuts } from "../../lib/openShortcuts";
import { useApp } from "../../state/app";
import { Button } from "../primitives/Button";
import { ListFrame } from "../primitives/Card";
import { ListRow } from "../primitives/ListRow";
import { ScrollArea } from "../primitives/ScrollArea";
import { SearchField } from "../primitives/SearchField";
import { SectionHeader } from "../primitives/SectionHeader";
import { Select } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { HarnessSettingsProvider } from "./harnessSettings";
import { SettingsActionsProvider, TitleAsideSlot, type SettingsActions } from "./pageContext";
import { SettingsGroup, SettingsRow } from "./parts";
import { ProjectScopeProvider } from "./scope";
import { SettingsNav } from "./SettingsNav";
import { markFromList } from "./sectionBack";
import { searchSettings, SECTIONS, sectionLabel, sectionOf, type IndexedRow, type SectionId } from "./settingsIndex";
import { UI_VERSION } from "../../lib/version";

const IntegrationsView = lazy(() => import("./IntegrationsView").then((m) => ({ default: m.IntegrationsView })));
const PluginsSection = lazy(() => import("./PluginsSection").then((m) => ({ default: m.PluginsSection })));
const ModesSection = lazy(() => import("./ModesSection").then((m) => ({ default: m.ModesSection })));
const BotsSection = lazy(() => import("./BotsSection").then((m) => ({ default: m.BotsSection })));
const GeneralSection = lazy(() => import("./GeneralSection").then((m) => ({ default: m.GeneralSection })));
const AppearanceSection = lazy(() => import("./GeneralSection").then((m) => ({ default: m.AppearanceSection })));
const ProvidersSection = lazy(() => import("./ProvidersSection").then((m) => ({ default: m.ProvidersSection })));
const ModelsSection = lazy(() => import("./ModelsSection").then((m) => ({ default: m.ModelsSection })));
const CommandsSection = lazy(() => import("./CommandsSection").then((m) => ({ default: m.CommandsSection })));
const PrivacySection = lazy(() => import("./PrivacySection").then((m) => ({ default: m.PrivacySection })));
const RemoteAccessSection = lazy(() => import("./RemoteAccessSection").then((m) => ({ default: m.RemoteAccessSection })));
const EditorSection = lazy(() => import("./ProjectSections").then((m) => ({ default: m.EditorSection })));
const UsageSection = lazy(() => import("./ProjectSections").then((m) => ({ default: m.UsageSection })));
const MemorySection = lazy(() => import("./ProjectSections").then((m) => ({ default: m.MemorySection })));

const SECTION_FALLBACK = <SkeletonList count={4} size="lg" />;

/** `projectId` is the project that was open when Settings was opened (null from Home): the per-project sections start on it. */
const CONTENT: Record<SectionId, (projectId: string | null) => ReactNode> = {
  general: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <GeneralSection />
    </Suspense>
  ),
  appearance: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <AppearanceSection />
    </Suspense>
  ),
  providers: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <ProvidersSection />
    </Suspense>
  ),
  models: (projectId) => (
    <Suspense fallback={SECTION_FALLBACK}>
      <ModelsSection projectId={projectId} />
    </Suspense>
  ),
  modes: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <ModesSection />
    </Suspense>
  ),
  bots: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <BotsSection />
    </Suspense>
  ),
  editor: (projectId) => (
    <Suspense fallback={SECTION_FALLBACK}>
      <EditorSection projectId={projectId} />
    </Suspense>
  ),
  integrations: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <IntegrationsView />
    </Suspense>
  ),
  plugins: () => (
    <Suspense fallback={<SkeletonList count={3} size="lg" />}>
      <PluginsSection />
    </Suspense>
  ),
  usage: (projectId) => (
    <Suspense fallback={SECTION_FALLBACK}>
      <UsageSection projectId={projectId} />
    </Suspense>
  ),
  memory: (projectId) => (
    <Suspense fallback={SECTION_FALLBACK}>
      <MemorySection projectId={projectId} />
    </Suspense>
  ),
  commands: (projectId) => (
    <Suspense fallback={SECTION_FALLBACK}>
      <CommandsSection projectId={projectId} />
    </Suspense>
  ),
  privacy: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <PrivacySection />
    </Suspense>
  ),
  remote: () => (
    <Suspense fallback={SECTION_FALLBACK}>
      <RemoteAccessSection />
    </Suspense>
  ),
  about: () => <AboutPage />,
};

/**
 * Decision 59: Settings is a page (`#/settings/<section>`), not a dialog. The settings navigation takes the sidebar's
 * place; the content is one centred column (880px, `settings-page`) of groups; rows and tables take its full width (one left and one right edge). Below 760px the navigation is a select on top and
 * rows stack their control under the text. Escape (outside a field with text) goes back.
 */
export function SettingsPage(props: {
  section: string;
  onBack(): void;
  connect(target: string): void;
  restart: (() => void) | undefined;
  /** The project open in the app when Settings was opened; null from Home. */
  projectId?: string | null;
}) {
  const section = sectionOf(props.section);
  // Direction 7: on the phone `#/settings/` is the list of sections and a section is a screen of its own, Back between them.
  const phone = usePhone();
  const device = useHost().remoteDevice;
  const index = phone && props.section === "";
  const [query, setQuery] = useState("");
  const searching = query.trim() !== "";
  const results = useMemo(() => searchSettings(query, { phone }), [query, phone]);
  const scroller = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<IndexedRow | null>(null);
  // U1 (polish 2026-12): the right of the title row, where a per-project section puts its project picker (`TitleAside`).
  const [titleAside, setTitleAside] = useState<HTMLDivElement | null>(null);
  const { connect, restart, onBack } = props;
  const actions = useMemo<SettingsActions>(
    () => ({
      // "providers" from another section is a jump to the Providers section, not a sheet.
      connect: (t) => (t === "providers" ? void (window.location.hash = settingsHref("providers")) : connect(t)),
      restart,
    }),
    [connect, restart],
  );
  // Not while a dialog (the connect sheet) is open over the page, and not from a field: Esc there is the field's.
  useEscape(true, () => {
    const t = document.activeElement;
    if (
      document.querySelector('[aria-modal="true"]') ||
      t instanceof HTMLInputElement ||
      t instanceof HTMLTextAreaElement ||
      t instanceof HTMLSelectElement ||
      (t instanceof HTMLElement && t.isContentEditable)
    )
      return;
    onBack();
  });

  // A new section starts at the top; a search result scrolls its row into view and focuses its control.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [section]);
  useEffect(() => {
    if (!target) return;
    const id = window.setTimeout(() => {
      // U7 (polish 2026-12): a row whose group is hidden for the current choice lands on the row that shows it.
      const row = document.getElementById(`row-${target.id}`) ?? (target.fallback ? document.getElementById(`row-${target.fallback}`) : null);
      row?.scrollIntoView({ block: "center" });
      row?.querySelector<HTMLElement>("button, input, a[href]")?.focus({ preventScroll: true });
      setTarget(null);
    }, 120);
    return () => window.clearTimeout(id);
  }, [target, section]);

  const open = (r: IndexedRow) => {
    setQuery("");
    window.location.hash = settingsHref(r.section);
    setTarget(r);
  };
  // S4: from the search field, ArrowDown goes to the first result and Enter opens it; arrows then move between results.
  const resultList = useRef<HTMLDivElement>(null);
  const searchKeys = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!searching) return;
    if (e.key === "ArrowDown") {
      const first = resultList.current?.querySelector<HTMLElement>("[data-row]");
      if (!first) return;
      e.preventDefault();
      first.focus();
    } else if (e.key === "Enter" && results[0]) {
      e.preventDefault();
      open(results[0]);
    }
  };

  // S6: the window's title names the page while it is open.
  useEffect(() => {
    const before = document.title;
    document.title = "Settings · Octo";
    return () => {
      document.title = before;
    };
  }, []);

  const titleHidden = !searching && (index || phone);
  const title = (
    <h1
      // 4: the title a route change focuses (lib/routeFocus.ts): programmatic focus, so no ring.
      id="octo-page-title"
      data-page-title
      tabIndex={-1}
      // The phone's header names the open section; the title here is for a screen reader only.
      className={cn("min-w-0 flex-1 px-settings-inset text-title text-fg focus-visible:shadow-none", titleHidden && "sr-only")}
    >
      {searching ? "Search" : index ? "Settings" : sectionLabel(section)}
    </h1>
  );
  const aside = <div ref={setTitleAside} data-title-aside className="flex min-w-0 items-center empty:hidden max-settings:w-full" />;

  return (
    <HarnessSettingsProvider>
      <SettingsActionsProvider value={actions}>
        <ProjectScopeProvider openProject={props.projectId ?? null}>
          <div data-settings className="flex h-full overflow-hidden bg-window text-fg">
            <SettingsNav section={section} searching={searching} query={query} onQuery={setQuery} onBack={onBack} onSearchKey={searchKeys} />
            <ScrollArea ref={scroller} role="main" aria-labelledby="octo-page-title" className="min-w-0 flex-1 overflow-x-hidden">
              <div
                // S1: one column for every section (Providers included) and one left edge (`settings-inset`) for the title, the
                // group captions and the rows' labels.
                // S5 (polish 2026-12): the 40px title row starts 8px under the top, level with the navigation's "Close settings".
                className="mx-auto flex w-full max-w-settings-page flex-col gap-6 px-6 pt-2 pb-10 max-sm:px-4 max-sm:pt-4"
              >
                {/* A9.1: on the phone the way back to the list is the header's "←" (PhoneChrome, `sectionBack`), not a link here. */}
                {index && <SearchField label="Search settings" value={query} onChange={setQuery} onKeyDown={searchKeys} />}
                {/* S4: under the floor the page's Back and the section menu are one header line, the search under it. */}
                <div className={cn("flex flex-col gap-2 settings:hidden", phone && "hidden")}>
                  <div className="flex h-ctl-lg items-center gap-2">
                    <Button variant="quiet" icon={ArrowLeft} onClick={onBack} title="Back to the app" className="-ml-2 shrink-0">
                      Back
                    </Button>
                    <div className="ml-auto w-48 min-w-0">
                      <Select
                        label="Section"
                        value={section}
                        options={SECTIONS.filter((x) => !sectionLocked(device, x.id) || x.id === section).map((x) => ({ value: x.id, label: x.label }))}
                        onChange={(v) => (window.location.hash = settingsHref(sectionOf(v)))}
                      />
                    </div>
                  </div>
                  <SearchField label="Search settings" value={query} onChange={setQuery} onKeyDown={searchKeys} />
                </div>
                {/* S5/U1 (polish 2026-12): one 40px title row, the section's project picker at its right; under the settings
                    breakpoint the picker takes its own line. On the phone (the title is for a screen reader) only the picker shows. */}
                {titleHidden ? (
                  <>
                    {title}
                    {aside}
                  </>
                ) : (
                  <div className="flex min-h-ctl-lg flex-wrap items-center gap-x-4 gap-y-2">
                    {title}
                    {aside}
                  </div>
                )}
                {index && !searching ? (
                  <ListFrame>
                    {SECTIONS.map((x) =>
                      sectionLocked(device, x.id) ? (
                        // Remote access: what this device may not change stays listed, disabled, with where to change it.
                        <ListRow key={x.id} size="lg" inset="lg" title={x.label} description={ON_YOUR_COMPUTER} disabled />
                      ) : (
                        <ListRow
                          key={x.id}
                          size="lg"
                          inset="lg"
                          title={x.label}
                          trailing={<Glyph icon={ChevronRight} size={16} className="text-fg-3" />}
                          trailingShown
                          onClick={() => {
                            markFromList();
                            window.location.hash = settingsHref(x.id);
                          }}
                        />
                      ),
                    )}
                  </ListFrame>
                ) : searching ? (
                  <Results query={query} results={results} onOpen={open} list={resultList} />
                ) : (
                  // B (a+b): every section, rows and tables alike, takes the whole centred column, so the page has one left
                  // and one right edge; a row's explanation keeps its own reading measure (SettingsRow).
                  <div className="flex flex-col gap-6">
                    {sectionLocked(device, section) ? (
                      // Reached by a link or a search result: the harness would refuse every change here.
                      <Notice tone="info">{`${sectionLabel(section)} can't be changed from this device. ${ON_YOUR_COMPUTER}.`}</Notice>
                    ) : (
                      <TitleAsideSlot.Provider value={titleAside}>{CONTENT[section](props.projectId ?? null)}</TitleAsideSlot.Provider>
                    )}
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>
        </ProjectScopeProvider>
      </SettingsActionsProvider>
    </HarnessSettingsProvider>
  );
}

/**
 * About: two groups named for what is in them (the page title already says "About"): the versions, and the help a person
 * can ask for. Harness, router (when one runs) and this UI's own version (`UI_VERSION`, one number with the harness and the router).
 */
function AboutPage() {
  const { version, routerVersion, demo, bridgeUrl, shell } = useApp();
  const phone = usePhone();
  return (
    <>
      <SettingsGroup label="Versions">
        <SettingsRow
          rowId="version"
          title="Harness version"
          description={demo ? "Demo data: no local service runs." : "The version of Octo's local service (the harness) this window uses."}
          control={<span className="text-sm text-fg-2 tabular-nums">{version ?? "Unknown"}</span>}
        />
        {routerVersion && (
          <SettingsRow
            title="Router version"
            description="The Octo router in front of the model API."
            control={<span className="text-sm text-fg-2 tabular-nums">{routerVersion}</span>}
          />
        )}
        <SettingsRow
          title="UI version"
          description="The version of this window's interface."
          control={<span className="text-sm text-fg-2 tabular-nums">{UI_VERSION}</span>}
        />
        {/* S6: a sentence a person would write. */}
        <SettingsRow
          title="App"
          description={demo ? `The ${shell} app, running on demo data.` : `The ${shell} app, connected to Octo's local service at ${bridgeUrl}.`}
        />
      </SettingsGroup>
      {/* A8: no keyboard on the phone, so no shortcuts list there. */}
      {!phone && (
        <SettingsGroup label="Help">
          <SettingsRow
            rowId="shortcuts"
            title="Keyboard shortcuts"
            description="Every shortcut in one list. Press ? outside a text field."
            control={
              <Button size="sm" onClick={openShortcuts}>
                Show shortcuts
              </Button>
            }
          />
        </SettingsGroup>
      )}
    </>
  );
}

function Results({
  query,
  results,
  onOpen,
  list,
}: {
  query: string;
  results: IndexedRow[];
  onOpen(r: IndexedRow): void;
  list: RefObject<HTMLDivElement | null>;
}) {
  useRowKeys(list);
  const sections = SECTIONS.filter((s) => results.some((r) => r.section === s.id));
  return (
    <>
      <p role="status" className="sr-only">
        {results.length === 0 ? `No setting matches “${query.trim()}”.` : `${results.length} ${results.length === 1 ? "setting" : "settings"} found.`}
      </p>
      {results.length === 0 ? (
        <p className="px-settings-inset text-sm text-fg-3">No setting matches “{query.trim()}”. Try a shorter word, or pick a section.</p>
      ) : (
        <div ref={list} className="flex flex-col gap-6">
          {sections.map((s) => (
            <section key={s.id} className="flex flex-col gap-1" aria-label={s.label}>
              <SectionHeader line="tight" className="px-settings-inset">
                {s.label}
              </SectionHeader>
              <ListFrame>
                {results
                  .filter((r) => r.section === s.id)
                  .map((r) => (
                    <ListRow key={r.id} size="lg" inset="md" title={r.title} description={r.description} onClick={() => onOpen(r)} />
                  ))}
              </ListFrame>
            </section>
          ))}
        </div>
      )}
    </>
  );
}

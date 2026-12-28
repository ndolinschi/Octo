import { SETTING_IDS, type AutoMemoryMode, type Project, type ProjectInput, type Provider, type ProviderList } from "@octo/agent-client";
import { useId, useState, type ReactNode } from "react";
import { setCompactFolders, useCompactFolders } from "../../lib/compactFoldersPref";
import { setFileIconTheme, useFileIconTheme, type FileIconTheme } from "../../lib/fileIconsPref";
import { canRun, useProviders } from "../../lib/providers";
import { settingsHref } from "../../lib/route";
import { choiceCodec, PREFS, usePersistentState, writePref } from "../../lib/storage";
import { useApp, useAppBridge } from "../../state/app";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { Segmented } from "../primitives/Segmented";
import { Select } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { Switch } from "../primitives/Switch";
import { TextField } from "../primitives/TextField";
import { useHarnessSettings } from "./harnessSettings";
import { CONTROL_W, LoadErrorRow, SaveStatus, SELECT_W, SettingsGroup, SettingsRow } from "./parts";
import { ScopePicker, useProjectScope } from "./scope";
import { useProjectDetails, type ProjectDetails } from "./useProjectDetails";
import { useSave } from "./useSave";

export { UsageSection } from "./UsageSection";

type Update = (id: string, patch: Partial<ProjectInput>) => Promise<void>;

/**
 * B10: a per-project section is one scope menu ("Settings for", the same control in Models, Commands, Memory and
 * Budget) and the chosen project's rows; loading, error and "no projects" are handled once here. U1 (polish 2026-12): the
 * menu sits in the page's title row; `scope` names the group's reach at the right of its caption.
 */
function PerProject(props: {
  label: string;
  scope?: string;
  rowId: string;
  details: ProjectDetails;
  retry(): void;
  openProject: string | null;
  footer?: string;
  row(p: Project): ReactNode;
}) {
  const { details } = props;
  const projects = details.status === "ready" ? details.projects : [];
  const { sorted, project, choose } = useProjectScope(projects, props.openProject);
  return (
    <>
      {project && <ScopePicker projects={sorted} value={project.id} onChange={choose} />}
      <SettingsGroup
        label={props.label}
        {...(props.scope ? { scope: props.scope } : {})}
        id={`row-${props.rowId}`}
        footer={details.status === "ready" && details.more > 0 ? `${props.footer ?? ""} ${details.more} older projects are not listed.`.trim() : props.footer}
      >
        {details.status === "loading" && <SkeletonList count={1} size="lg" twoLine />}
        {details.status === "error" && (
          <LoadErrorRow what="projects" message={details.message} hint="Check that Octo's local service is running, then retry." onRetry={props.retry} />
        )}
        {details.status === "ready" && !project && <SettingsRow title="No projects yet" description="Each project you create can be set here." />}
        {project && props.row(project)}
      </SettingsGroup>
    </>
  );
}

function ProjectSelect<T extends string>(props: {
  rowId?: string;
  project: Project;
  value: T;
  options: readonly { id: T; label: string }[];
  title: string;
  description: ReactNode;
  patch(v: T): Partial<ProjectInput>;
  update: Update;
  /** U2 (polish 2026-12): shown but not changeable; `description` then says why. */
  disabled?: boolean;
}) {
  const [saved, run] = useSave();
  const id = useId();
  return (
    <SettingsRow
      {...(props.rowId ? { rowId: props.rowId } : {})}
      title={props.title}
      htmlFor={id}
      description={props.description}
      status={<SaveStatus state={saved} />}
      control={
        <div className={SELECT_W}>
          <Select
            size="sm"
            id={id}
            label={`${props.title} for ${props.project.name}`}
            value={props.value}
            disabled={props.disabled === true}
            options={props.options.map((o) => ({ value: o.id, label: o.label }))}
            onChange={(value) => {
              const v = props.options.find((o) => o.id === value)?.id;
              if (v !== undefined) void run(() => props.update(props.project.id, props.patch(v)));
            }}
          />
        </div>
      }
    />
  );
}

const COMPLETION = [
  { id: "off", label: "Off" },
  { id: "small", label: "Small tier (Ollama)" },
] as const;

type CompletionMode = (typeof COMPLETION)[number]["id"];

const autoSaveCodec = choiceCodec(["on", "off"] as const, "off");

/** Global code editor settings: files & auto-save (this device), inline completion & Ollama small tier (all projects). */
export function EditorSection(_props?: { projectId?: string | null }) {
  const bridge = useAppBridge();
  const providers = useProviders(bridge);
  const harness = useHarnessSettings();
  const list = providers.status === "ready" ? providers.list : null;
  const ollama = list?.providers.find((p) => p.kind === "ollama");
  const modelSetting = harness.get(SETTING_IDS.modelCompletion);
  const configuredSmall = (typeof modelSetting?.value === "string" && modelSetting.value.trim()) || ollama?.default_model || "qwen2.5-coder:1.5b";
  return (
    <>
      <EditorFilesGroup />
      <SettingsGroup
        label="Inline completion"
        footer="Applies to every project. Suggests code as you type in the editor using Ollama's dedicated small tier; coding agents and higher chat tiers are not used."
      >
        {harness.load.status === "unavailable" && (
          <SettingsRow rowId="completion" title="Suggestions" description="This window can't read or change Octo's settings." />
        )}
        {harness.load.status === "loading" && <SkeletonList count={1} size="lg" twoLine />}
        {harness.load.status === "error" && (
          <LoadErrorRow what="settings" message={harness.load.message} hint="Octo's local service answers only on this computer." onRetry={harness.reload} />
        )}
        {harness.load.status === "ready" && <CompletionModeRow configuredSmall={configuredSmall} list={list} ollama={ollama} />}
      </SettingsGroup>
      <SettingsGroup label="Ollama small tier" footer="Local Ollama model and endpoint used when inline completion is set to Small tier (Ollama).">
        {harness.load.status === "unavailable" && <SettingsRow title="Not available here" description="This window can't read or change Octo's settings." />}
        {harness.load.status === "loading" && <SkeletonList count={2} size="lg" twoLine />}
        {harness.load.status === "error" && (
          <LoadErrorRow what="settings" message={harness.load.message} hint="Octo's local service answers only on this computer." onRetry={harness.reload} />
        )}
        {harness.load.status === "ready" && (
          <>
            <HarnessTextRow
              settingId={SETTING_IDS.modelCompletion}
              rowId="completion-model"
              title="Ollama small-tier model"
              description="Ollama model tag used for inline completions."
              placeholder="qwen2.5-coder:1.5b"
              widthClass={CONTROL_W.lg}
            />
            <HarnessTextRow
              settingId={SETTING_IDS.ollamaBaseUrl}
              rowId="ollama-url"
              title="Ollama server URL"
              description="Leave empty to use http://127.0.0.1:11434."
              placeholder="http://127.0.0.1:11434"
              widthClass={CONTROL_W.lg}
            />
          </>
        )}
      </SettingsGroup>
      {/* B9: plugins have their own section; Editor keeps a way there (the palette's "Open integrations" lands here). */}
      <SettingsGroup label="Language help">
        <SettingsRow
          title="Integrations"
          description="Language help, agents and extra tools from plugins have their own section."
          control={
            <Button size="sm" onClick={() => (window.location.hash = settingsHref("integrations"))}>
              Open Integrations
            </Button>
          }
        />
      </SettingsGroup>
    </>
  );
}

function CompletionModeRow({ configuredSmall, list, ollama }: { configuredSmall: string; list: ProviderList | null; ollama: Provider | undefined }) {
  const { refreshConfig } = useApp();
  const harness = useHarnessSettings();
  const [saved, run] = useSave();
  const id = useId();
  const setting = harness.get(SETTING_IDS.completionMode);
  const raw = typeof setting?.value === "string" ? setting.value.trim() : "";
  const value: CompletionMode = raw === "small" ? "small" : "off";
  const editable = setting ? setting.editable : true;
  // A3: a value that cannot run is said the same way as everywhere else (the warn tone and a reason).
  const stuck = value !== "off" && list !== null && !canRun(list, value);
  return (
    <SettingsRow
      rowId="completion"
      title="Suggestions"
      htmlFor={id}
      description={
        setting && !setting.editable ? (
          (setting.note ?? `Set by the ${setting.source}.`)
        ) : value === "off" ? (
          "No suggestions."
        ) : stuck ? (
          <Notice
            tone="warn"
            action={
              <a href={settingsHref("providers")} className="text-link underline-offset-2 hover:underline">
                Check again
              </a>
            }
          >
            {ollama?.state === "not_running"
              ? `Cannot run: ${ollama.problem?.message ?? "Ollama is not running."} Start it, or check the server URL below.`
              : "Cannot run: check the Ollama server URL and model below."}
          </Notice>
        ) : (
          `Runs through Ollama's dedicated small tier (${configuredSmall}).`
        )
      }
      status={<SaveStatus state={saved} />}
      control={
        <div className={SELECT_W}>
          <Select
            size="sm"
            id={id}
            label="Suggestions"
            value={value}
            disabled={!editable}
            options={COMPLETION.map((o) => ({ value: o.id, label: o.label }))}
            onChange={(next) => {
              const v = COMPLETION.find((o) => o.id === next)?.id;
              if (!v) return;
              void run(async () => {
                await harness.save({ set: { [SETTING_IDS.completionMode]: v } });
                await refreshConfig();
              });
            }}
          />
        </div>
      }
    />
  );
}

/** Device-local editor and file tree preferences (not per project): auto-save, compact folders, and file icons. */
function EditorFilesGroup() {
  const [autoSave, setAutoSave] = usePersistentState(PREFS.editorAutoSave, autoSaveCodec, { persistInitial: false });
  const on = useCompactFolders();
  const iconTheme = useFileIconTheme();
  const autoSaveId = useId();
  const compactId = useId();
  const [savedAutoSave, runAutoSave] = useSave();
  const [saved, run] = useSave();
  const [savedIcons, runIcons] = useSave();
  return (
    <SettingsGroup label="Editor and files" footer="Applies to every project on this device.">
      <SettingsRow
        rowId="editor-auto-save"
        title="Auto-save"
        htmlFor={autoSaveId}
        description="Automatically save edited files shortly after you stop typing."
        status={<SaveStatus state={savedAutoSave} />}
        control={
          <Switch
            id={autoSaveId}
            label="Auto-save"
            checked={autoSave === "on"}
            onChange={(next) =>
              void runAutoSave(async () => {
                const encoded = autoSaveCodec.stringify(next ? "on" : "off");
                if (!writePref(PREFS.editorAutoSave, encoded)) throw new Error("Could not save: the browser's storage is full or blocked");
                setAutoSave(next ? "on" : "off");
              })
            }
          />
        }
      />
      <SettingsRow
        rowId="compact-folders"
        title="Compact folders"
        htmlFor={compactId}
        description="Folders that hold only one folder share a row: src/main/java, and com.acme.app inside a Java source folder."
        status={<SaveStatus state={saved} />}
        control={
          <Switch
            id={compactId}
            label="Compact folders"
            checked={on}
            onChange={(next) =>
              void run(async () => {
                if (!setCompactFolders(next)) throw new Error("Could not save: the browser's storage is full or blocked");
                await Promise.resolve();
              })
            }
          />
        }
      />
      <SettingsRow
        rowId="file-icons"
        title="File icons"
        description="Use colored VSCode folder and file icons, or minimal monochrome glyphs."
        status={<SaveStatus state={savedIcons} />}
        control={
          <Segmented<FileIconTheme>
            label="File icons"
            value={iconTheme}
            options={[
              { id: "vscode", label: "VSCode icons" },
              { id: "minimal", label: "Minimal" },
            ]}
            onChange={(next) =>
              void runIcons(async () => {
                if (!setFileIconTheme(next)) throw new Error("Could not save: the browser's storage is full or blocked");
                await Promise.resolve();
              })
            }
          />
        }
      />
    </SettingsGroup>
  );
}

function HarnessTextRow({
  settingId,
  rowId,
  title,
  description,
  placeholder,
  widthClass,
}: {
  settingId: string;
  rowId: string;
  title: string;
  description: string;
  placeholder: string;
  widthClass: string;
}) {
  const harness = useHarnessSettings();
  const [saved, run] = useSave();
  const id = useId();
  const s = harness.get(settingId);
  const stored = typeof s?.value === "string" ? s.value : "";
  const [draft, setDraft] = useState<string | null>(null);
  if (!s) return null;
  const value = draft ?? stored;
  const commit = () => {
    if (draft === null || draft.trim() === stored) return setDraft(null);
    void run(() => harness.save({ set: { [s.id]: draft.trim() } })).then((ok) => ok && setDraft(null));
  };
  return (
    <SettingsRow
      rowId={rowId}
      title={title}
      htmlFor={id}
      description={s.editable ? description : (s.note ?? `Set by the ${s.source}.`)}
      status={<SaveStatus state={saved} />}
      control={
        <div className={widthClass}>
          <TextField
            size="sm"
            id={id}
            value={value}
            disabled={!s.editable}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape" && draft !== null) {
                e.preventDefault();
                setDraft(null);
              }
            }}
            className="font-mono"
          />
        </div>
      }
    />
  );
}

const CONTEXT = [
  { id: "full", label: "Full history" },
  { id: "window", label: "Recent window" },
] as const;

const RECENT_EXCHANGES = [
  { id: "3", label: "3 exchanges" },
  { id: "5", label: "5 exchanges" },
  { id: "8", label: "8 exchanges" },
  { id: "10", label: "10 exchanges" },
  { id: "15", label: "15 exchanges" },
  { id: "20", label: "20 exchanges" },
] as const;

const AUTO_MEMORY: readonly { id: AutoMemoryMode; label: string }[] = [
  { id: "off", label: "Off (ask first)" },
  { id: "review", label: "Review each item" },
  { id: "allow", label: "Allow automatically" },
  { id: "blocked", label: "Blocked for this project" },
];

function autoMemoryDescription(mode: AutoMemoryMode): string {
  switch (mode) {
    case "allow":
      return "Saves remembered facts and updates end-of-turn digests without asking.";
    case "review":
      return "Asks you to save or skip each item before it enters memory.";
    case "blocked":
      return "Memory is disabled for this project and hidden from the sidebar '+' and workspace menus.";
    default:
      return "Memory is off by default; asks to enable with Allow, Review, or Block when the model wants to remember something.";
  }
}

function AutoMemoryGlobalRow() {
  const harness = useHarnessSettings();
  const [saved, run] = useSave();
  const id = useId();
  if (harness.load.status === "loading") return <SkeletonList count={1} size="lg" twoLine />;
  if (harness.load.status === "error") {
    return <LoadErrorRow what="settings" message={harness.load.message} hint="Retry once Octo's local service is running." onRetry={harness.reload} />;
  }
  const s = harness.get(SETTING_IDS.featureAutoMemory);
  return (
    <SettingsRow
      rowId="feature-auto-memory"
      // U2 (polish 2026-12): the switch that lets the per-project auto-memory run at all, named for what it allows.
      title="Allow auto-memory"
      htmlFor={s ? id : undefined}
      help={s?.hint}
      description={
        s ? "Lets agents ask before saving memories and update end-of-turn digests, as each project allows below." : "Not available on this connection."
      }
      status={<SaveStatus state={saved} />}
      control={
        s ? (
          <Switch
            id={id}
            label="Allow auto-memory"
            disabled={!s.editable}
            checked={s.value === true}
            onChange={(on) => void run(() => harness.save({ set: { [s.id]: on } }))}
          />
        ) : undefined
      }
    />
  );
}

export function MemorySection({ projectId }: { projectId: string | null }) {
  const { details, update, retry } = useProjectDetails(projectId);
  const harness = useHarnessSettings();
  const globalAutoMemory = harness.get(SETTING_IDS.featureAutoMemory);
  const globalAutoMemoryOff = harness.load.status === "ready" && globalAutoMemory !== undefined && globalAutoMemory.value !== true;
  return (
    <>
      {/* U2 (polish 2026-12): the groups are named for their reach; the global switch gates the project's auto-memory row. */}
      <SettingsGroup label="All projects">
        <AutoMemoryGlobalRow />
      </SettingsGroup>
      <PerProject
        label="This project"
        rowId="memory"
        details={details}
        retry={retry}
        openProject={projectId}
        footer="Full history sends the whole conversation; Recent window builds the context from memory, tasks and the last exchanges."
        row={(p) => {
          const m = { context: "full" as const, recent_exchanges: 5, auto_memory: "off" as const, ...p.memory };
          const autoMode: AutoMemoryMode = p.memory?.auto_memory ?? "off";
          const recentValue = String(m.recent_exchanges);
          const recentOptions: readonly { id: string; label: string }[] = RECENT_EXCHANGES.some((o) => o.id === recentValue)
            ? RECENT_EXCHANGES
            : [...RECENT_EXCHANGES, { id: recentValue, label: `${m.recent_exchanges} ${m.recent_exchanges === 1 ? "exchange" : "exchanges"}` }];
          return (
            <>
              <ProjectSelect
                key={`${p.id}:auto`}
                rowId="auto-memory"
                project={p}
                value={autoMode}
                options={AUTO_MEMORY}
                title="Auto-memory"
                disabled={globalAutoMemoryOff}
                description={globalAutoMemoryOff ? "Off for every project: turn on Allow auto-memory above to choose here." : autoMemoryDescription(autoMode)}
                patch={(v) => ({ memory: { auto_memory: v } })}
                update={update}
              />
              <ProjectSelect
                key={`${p.id}:context`}
                rowId="context"
                project={p}
                value={m.context}
                options={CONTEXT}
                title="Context mode"
                description={m.context === "window" ? `The last ${m.recent_exchanges} exchanges, plus memory.` : "Every message, summarised when it gets long."}
                patch={(v) => ({ memory: { context: v } })}
                update={update}
              />
              {m.context === "window" && (
                <ProjectSelect
                  key={`${p.id}:recent-exchanges`}
                  rowId="recent-exchanges"
                  project={p}
                  value={recentValue}
                  options={recentOptions}
                  title="Recent exchanges"
                  description="How many recent user exchanges stay in the prompt window alongside saved memory."
                  patch={(v) => ({ memory: { recent_exchanges: Number(v) } })}
                  update={update}
                />
              )}
            </>
          );
        }}
      />
    </>
  );
}

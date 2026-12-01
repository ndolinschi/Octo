import type {
  AccessMode,
  Bot,
  BotAvatarColor,
  BotAvatarIcon,
  BotLibraryItem,
  BotRoutine,
  BotRoutineTriggerKind,
  BotUnattendedPolicy,
} from "@octo/agent-client";
import { Clock, Info, Plus, Square, Trash2, Webhook, X, Zap } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ACCESS_DETAIL, ACCESS_LABEL, ACCESS_MODES } from "../../lib/access";
import { formatBotBytes, isUnattendedPolicy, routineScheduleSummary, UNATTENDED_POLICY_DETAIL, UNATTENDED_POLICY_OPTIONS } from "../../lib/bots";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { useListStops } from "../../lib/listStops";
import { PANEL_COLUMN } from "../../lib/panelColumn";
import { usePhone } from "../../lib/phone";
import { afterBotDeleted } from "../../lib/route";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { useNav } from "../../state/nav";
import type { TabId } from "../../state/workspace/layout";
import { Button } from "../primitives/Button";
import { Card, ListFrame } from "../primitives/Card";
import { Checkbox } from "../primitives/Checkbox";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { FieldRow } from "../primitives/FieldRow";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListDetail } from "../primitives/ListDetail";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { FormActions, Panel, PanelBody, PanelEmpty } from "../primitives/Panel";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Select, type SelectOption } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";
import { ViewTabs, type ViewTab } from "../primitives/ViewTabs";
import { BotAvatarPicker } from "../shared/BotAvatar";
import { BOT_SECTION_TABS } from "../shared/botSectionMeta";
import { ModelPicker } from "../shared/ModelPicker";
import type { LightboxMedia } from "./MediaLightbox";
import { RoutineDetailPane, RoutineForm, RunStatusGlyph } from "./RoutineDetailSheet";
import { routineEventSummary } from "./routineEvents";

const BotLibraryTab = lazy(() => import("./BotLibraryTab").then((m) => ({ default: m.BotLibraryTab })));
const MediaLightbox = lazy(() => import("./MediaLightbox").then((m) => ({ default: m.MediaLightbox })));

const EMPTY_LIBRARY: BotLibraryItem[] = [];
const EMPTY_ROUTINES: BotRoutine[] = [];
const NEW_ROUTINE_ID = "__new_routine__";

const ACCESS_OPTIONS: readonly SelectOption[] = ACCESS_MODES.map((m) => ({
  value: m,
  label: ACCESS_LABEL[m],
  description: ACCESS_DETAIL[m],
}));

export type BotConfigTab = "config" | "routines" | "library";

const CONFIG_TABS: readonly ViewTab<BotConfigTab>[] = [
  { id: "config", label: "Config" },
  { id: "routines", label: "Routines" },
  { id: "library", label: "Library" },
];

export type BotConfigPanelProps = {
  bot: Bot;
  view: BotConfigTab;
  tab?: TabId | undefined;
  onViewChange(view: BotConfigTab): void;
  /** When hosted inside `BotTabView`, the parent renders each section as its own dock tab. */
  hideTabs?: boolean;
  onDeleted?: (() => void) | undefined;
  onEditRoutineInChat?: ((prompt: string) => void) | undefined;
};

function routineIcon(kind: BotRoutineTriggerKind) {
  if (kind === "webhook") return Webhook;
  if (kind === "event") return Zap;
  return Clock;
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((x) => set.has(x));
}

function isAccessMode(value: string): value is AccessMode {
  return value === "read_only" || value === "supervised" || value === "full";
}

function BotPanelPurpose({ section }: { section: BotConfigTab }) {
  if (usePhone()) return null;
  return <IconButton icon={Info} size="sm" label={BOT_SECTION_TABS[section].purpose} className="text-fg-3" />;
}

/** Row inside a `ListFrame` matching Settings row anatomy (label + description on the left, control on the right). */
function ConfigRow(props: { title: ReactNode; description?: ReactNode; htmlFor?: string; control?: ReactNode }) {
  return (
    <div className="flex min-h-settings-row flex-wrap items-center justify-between gap-3 px-card py-3">
      <div className="min-w-0 flex-1">
        {props.htmlFor ? (
          <label htmlFor={props.htmlFor} className="block text-sm text-fg">
            {props.title}
          </label>
        ) : (
          <div className="text-sm text-fg">{props.title}</div>
        )}
        {props.description !== undefined && <div className="mt-0.5 text-xs text-fg-3">{props.description}</div>}
      </div>
      {props.control !== undefined && <div className="flex shrink-0 items-center gap-2">{props.control}</div>}
    </div>
  );
}

function BotConfigForm(props: { bot: Bot; views?: ReactNode; onDeleted?: (() => void) | undefined }) {
  const { bot, views } = props;
  const { projects } = useApp();
  const bots = useBots();
  const nav = useNav();
  const [name, setName] = useState(bot.name);
  const [charter, setCharter] = useState(bot.charter);
  const [avatarIcon, setAvatarIcon] = useState<BotAvatarIcon>(bot.avatar_icon);
  const [avatarColor, setAvatarColor] = useState<BotAvatarColor>(bot.avatar_color);
  const [model, setModel] = useState(bot.model);
  const [accessMode, setAccessMode] = useState<AccessMode>(bot.access_mode);
  const [unattended, setUnattended] = useState<BotUnattendedPolicy>(bot.unattended_policy);
  const [linked, setLinked] = useState<string[]>(bot.linked_projects);
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState<"pin" | "role" | "temp" | "stop" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const id = useId();
  const nameId = `${id}-name`;
  const charterId = `${id}-charter`;
  const accessId = `${id}-access`;
  const unattendedId = `${id}-unattended`;
  const pinId = `${id}-pin`;
  const roleId = `${id}-role`;

  // Keep untouched fields in sync when the bot is updated externally (e.g. from the Composer chips or Settings).
  const prevBotRef = useRef(bot);
  useEffect(() => {
    const prev = prevBotRef.current;
    if (prev === bot) return;
    prevBotRef.current = bot;
    setName((v) => (v === prev.name ? bot.name : v));
    setCharter((v) => (v === prev.charter ? bot.charter : v));
    setAvatarIcon((v) => (v === prev.avatar_icon ? bot.avatar_icon : v));
    setAvatarColor((v) => (v === prev.avatar_color ? bot.avatar_color : v));
    setModel((v) => (v === prev.model ? bot.model : v));
    setAccessMode((v) => (v === prev.access_mode ? bot.access_mode : v));
    setUnattended((v) => (v === prev.unattended_policy ? bot.unattended_policy : v));
    setLinked((v) => (sameStringSet(v, prev.linked_projects) ? bot.linked_projects : v));
  }, [bot]);

  const availableProjects = useMemo(() => (projects ?? []).filter((p) => p.id !== "__bots__"), [projects]);

  const dirty =
    name.trim() !== bot.name ||
    charter !== bot.charter ||
    avatarIcon !== bot.avatar_icon ||
    avatarColor !== bot.avatar_color ||
    model !== bot.model ||
    accessMode !== bot.access_mode ||
    unattended !== bot.unattended_policy ||
    !sameStringSet(linked, bot.linked_projects);

  const toggleProject = (projectId: string, on: boolean) => {
    setLinked((prev) => (on ? (prev.includes(projectId) ? prev : [...prev, projectId]) : prev.filter((pid) => pid !== projectId)));
  };

  const resetDraft = () => {
    setName(bot.name);
    setCharter(bot.charter);
    setAvatarIcon(bot.avatar_icon);
    setAvatarColor(bot.avatar_color);
    setModel(bot.model);
    setAccessMode(bot.access_mode);
    setUnattended(bot.unattended_policy);
    setLinked(bot.linked_projects);
    setError(null);
    setNotice(null);
  };

  const handleSave = async () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setError("Name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await bots.updateBot(bot.id, {
        name: cleanName,
        charter,
        avatar_icon: avatarIcon,
        avatar_color: avatarColor,
        model,
        access_mode: accessMode,
        unattended_policy: unattended,
        linked_projects: linked,
      });
      setNotice("Saved changes.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePin = async (pinned: boolean) => {
    setBusyAction("pin");
    setError(null);
    try {
      await bots.updateBot(bot.id, { pinned });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleCoordinator = async (coordinator: boolean) => {
    setBusyAction("role");
    setError(null);
    try {
      await bots.updateBot(bot.id, { role: coordinator ? "hub" : "spoke" });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleCleanTemp = async () => {
    setBusyAction("temp");
    setError(null);
    setNotice(null);
    try {
      await bots.resetComputerTemp();
      setNotice("Temporary workspace files cleared.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    setBusyAction("stop");
    setError(null);
    try {
      await bots.stopBot(bot.id);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async () => {
    setBusyAction("delete");
    setError(null);
    try {
      await bots.deleteBot(bot.id);
      setConfirmDelete(false);
      afterBotDeleted(bot.id, nav.workspace()?.closeBotTabs);
      props.onDeleted?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const computer = bots.state.computer;
  const statusNotice = error ? (
    <Notice tone="error" form="line">
      {error}
    </Notice>
  ) : notice ? (
    <Notice tone="success" form="line">
      {notice}
    </Notice>
  ) : undefined;

  return (
    <Panel
      name="bot-config"
      title={`${bot.name} — ${BOT_SECTION_TABS.config.label}`}
      lead={<BotPanelPurpose section="config" />}
      notice={statusNotice}
      views={views}
      column="measure"
    >
      <form
        data-bot-config-root
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty && !saving) void handleSave();
        }}
        className="@container flex h-full min-h-0 flex-1 flex-col"
      >
        <PanelBody fade className="min-h-0 flex-1">
          <div data-bot-config-panel className={cn("flex flex-col gap-5 pt-2 pb-4", PANEL_COLUMN)}>
            <section className="flex flex-col gap-1">
              <SectionHeader inset line="tight">
                Identity
              </SectionHeader>
              <Card surface="raised" padding="lg">
                <div className="flex flex-col gap-4">
                  <Field label="Avatar" hint="Choose a shape and color shown in the sidebar and tabs.">
                    <BotAvatarPicker icon={avatarIcon} color={avatarColor} onChangeIcon={setAvatarIcon} onChangeColor={setAvatarColor} />
                  </Field>
                  <Field label="Name" htmlFor={nameId}>
                    <TextField id={nameId} data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Bot name" />
                  </Field>
                  <Field label="Instructions" htmlFor={charterId} hint="Charter and standing guidance applied to this bot's thread and routines.">
                    <TextArea
                      id={charterId}
                      value={charter}
                      onChange={(e) => setCharter(e.target.value)}
                      rows={4}
                      placeholder="Describe what this bot owns and how it should work."
                    />
                  </Field>
                </div>
              </Card>
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader inset line="tight">
                Execution
              </SectionHeader>
              <Card surface="raised" padding="lg">
                <div className="flex flex-col gap-4">
                  <Field label="Model" hint="Leave empty to inherit Octo's default orchestrator model.">
                    <div className="flex items-center gap-2">
                      <ModelPicker
                        variant="field"
                        side="bottom"
                        custom
                        label="Model"
                        value={model}
                        tip={model ? undefined : "Model: Inherit default"}
                        onChoose={setModel}
                        className="min-w-0 flex-1"
                      >
                        {model ? undefined : "Inherit default"}
                      </ModelPicker>
                      {model && <IconButton icon={X} size="sm" label="Use default model" onClick={() => setModel("")} />}
                    </div>
                  </Field>
                  <FieldRow
                    fields={[
                      {
                        id: accessId,
                        label: "Permissions",
                        control: (
                          <Select
                            id={accessId}
                            size="sm"
                            label="Permissions"
                            value={accessMode}
                            options={ACCESS_OPTIONS}
                            onChange={(v) => {
                              if (isAccessMode(v)) setAccessMode(v);
                            }}
                            className="w-full"
                          />
                        ),
                      },
                      {
                        id: unattendedId,
                        label: "Unattended routines",
                        control: (
                          <Select
                            id={unattendedId}
                            size="sm"
                            label="Unattended routines"
                            value={unattended}
                            options={UNATTENDED_POLICY_OPTIONS}
                            onChange={(v) => {
                              if (isUnattendedPolicy(v)) setUnattended(v);
                            }}
                            className="w-full"
                          />
                        ),
                      },
                    ]}
                    hint={`${ACCESS_DETAIL[accessMode]}. Unattended: ${UNATTENDED_POLICY_DETAIL[unattended]}`}
                  />
                </div>
              </Card>
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader inset line="tight">
                Role &amp; sidebar
              </SectionHeader>
              <ListFrame>
                <ConfigRow
                  htmlFor={roleId}
                  title="Coordinator bot"
                  description="Allow this bot to summarize status and delegate scoped tasks to other bots."
                  control={
                    <Switch
                      id={roleId}
                      label="Coordinator bot"
                      checked={bot.role === "hub"}
                      disabled={busyAction === "role"}
                      onChange={(next) => void handleToggleCoordinator(next)}
                    />
                  }
                />
                <ConfigRow
                  htmlFor={pinId}
                  title="Pin in sidebar"
                  description="Keep this bot near the top of the Bots list."
                  control={
                    <Switch
                      id={pinId}
                      label="Pin in sidebar"
                      checked={bot.pinned}
                      disabled={busyAction === "pin"}
                      onChange={(next) => void handleTogglePin(next)}
                    />
                  }
                />
              </ListFrame>
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader inset line="tight">
                Linked projects
              </SectionHeader>
              <Card surface="raised" padding="md">
                {availableProjects.length === 0 ? (
                  <p className="text-xs text-fg-3">No projects available to link yet.</p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {availableProjects.map((project) => (
                      <Checkbox
                        key={project.id}
                        checked={linked.includes(project.id)}
                        onChange={(on) => toggleProject(project.id, on)}
                        label={project.name}
                        description={project.description || undefined}
                      />
                    ))}
                  </div>
                )}
              </Card>
            </section>

            <section className="flex flex-col gap-1">
              <SectionHeader inset line="tight">
                Workspace
              </SectionHeader>
              <ListFrame>
                {computer && (
                  <ConfigRow
                    title={
                      <span className="block truncate font-mono text-xs text-fg-2" title={computer.workspace_path}>
                        {computer.workspace_path}
                      </span>
                    }
                    description={
                      <span className="tabular-nums">
                        {formatBotBytes(computer.disk_used_bytes)} used · {computer.active_procs} active {computer.active_procs === 1 ? "process" : "processes"}
                      </span>
                    }
                    control={
                      <Button variant="secondary" size="sm" loading={busyAction === "temp"} onClick={() => void handleCleanTemp()}>
                        Clean temp
                      </Button>
                    }
                  />
                )}
                {(bot.state === "working" || bot.state === "waiting") && (
                  <ConfigRow
                    title="Active turn"
                    description="Stop this bot's current turn before deleting or resetting."
                    control={
                      <Button variant="secondary" size="sm" icon={Square} loading={busyAction === "stop"} onClick={() => void handleStop()}>
                        Stop bot
                      </Button>
                    }
                  />
                )}
                <ConfigRow
                  title="Delete bot"
                  description="Removes this bot, its routines, and its library index."
                  control={
                    <Button
                      variant="quiet"
                      size="sm"
                      icon={Trash2}
                      disabled={bot.state === "working" || bot.state === "waiting"}
                      onClick={() => setConfirmDelete(true)}
                    >
                      Delete bot
                    </Button>
                  }
                />
              </ListFrame>
            </section>
          </div>
        </PanelBody>

        {dirty && (
          <div data-bot-config-dirty className="shrink-0 border-t border-line bg-panel px-pane py-2">
            <FormActions className={cn("px-2", PANEL_COLUMN)}>
              <span className="mr-auto text-xs text-fg-2">Unsaved changes</span>
              <Button variant="quiet" size="sm" disabled={saving} onClick={resetDraft}>
                Discard
              </Button>
              <Button variant="primary" size="sm" type="submit" loading={saving}>
                Save changes
              </Button>
            </FormActions>
          </div>
        )}

        <Presence show={confirmDelete}>
          {confirmDelete && (
            <Dialog
              title={`Delete ${bot.name}?`}
              description="This removes the bot, its routines, and its library index. Files already written to disk are not erased."
              onClose={() => setConfirmDelete(false)}
              footer={
                <>
                  <Button variant="quiet" onClick={() => setConfirmDelete(false)}>
                    Cancel
                  </Button>
                  <Button variant="danger" autoFocus loading={busyAction === "delete"} onClick={() => void handleDelete()}>
                    Delete bot
                  </Button>
                </>
              }
            >
              {(bot.state === "working" || bot.state === "waiting") && <Notice tone="warn">Stop this bot before deleting it.</Notice>}
            </Dialog>
          )}
        </Presence>
      </form>
    </Panel>
  );
}

type RoutineViewMode = "view" | "edit" | "new";

function BotRoutinesView(props: {
  bot: Bot;
  loading: boolean;
  loadError: string | null;
  onRetry(): void;
  views?: ReactNode;
  onEditInChat?: ((prompt: string) => void) | undefined;
}) {
  const { bot, loading, loadError, onRetry, views, onEditInChat } = props;
  const bots = useBots();
  const routines = bots.state.routinesByBot[bot.id] ?? EMPTY_ROUTINES;
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [mode, setMode] = useState<RoutineViewMode>("view");
  const [secretsByRoutine, setSecretsByRoutine] = useState<Record<string, string | null>>({});

  const listRef = useRef<HTMLUListElement>(null);
  useListStops(listRef);

  const selected = routines.find((r) => r.id === chosenId) ?? null;
  // Wide: open the first routine automatically so the detail pane is never blank. Narrow: stay on list until picked.
  const current = mode === "new" ? null : (selected ?? routines[0] ?? null);

  const pick = (id: string | null) => {
    setChosenId(id);
    setMode("view");
  };

  const openCreate = () => {
    setMode("new");
  };

  const countLabel = !loading && routines.length > 0 ? `${routines.length} ${routines.length === 1 ? "routine" : "routines"}` : undefined;
  const refreshNotice =
    loadError && routines.length > 0 ? (
      <Notice
        tone="error"
        form="line"
        action={
          <Button variant="quiet" size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {loadError}
      </Notice>
    ) : undefined;

  const detailNode =
    mode === "new" ? (
      <RoutineForm
        key="new-routine"
        bot={bot}
        onCancel={() => setMode("view")}
        onSaved={({ routine, webhookSecret }) => {
          if (webhookSecret) {
            setSecretsByRoutine((prev) => ({ ...prev, [routine.id]: webhookSecret }));
          }
          pick(routine.id);
        }}
      />
    ) : current === null ? null : mode === "edit" ? (
      <RoutineForm
        key={`edit-${current.id}`}
        bot={bot}
        routine={current}
        onCancel={() => setMode("view")}
        onSaved={({ routine }) => {
          pick(routine.id);
        }}
      />
    ) : (
      <RoutineDetailPane
        key={current.id}
        bot={bot}
        routine={current}
        freshSecret={secretsByRoutine[current.id] ?? null}
        onSecretRotated={(secret) => setSecretsByRoutine((prev) => ({ ...prev, [current.id]: secret }))}
        onEdit={() => setMode("edit")}
        onDeleted={() => pick(null)}
        onEditInChat={(prompt) => onEditInChat?.(prompt)}
      />
    );

  return (
    <Panel
      name="bot-routines"
      title={`${bot.name} — ${BOT_SECTION_TABS.routines.label}`}
      lead={<BotPanelPurpose section="routines" />}
      meta={countLabel}
      notice={refreshNotice}
      views={views}
      actions={
        <Button variant="quiet" size="sm" icon={Plus} disabled={mode === "new"} onClick={openCreate}>
          New routine
        </Button>
      }
    >
      {loading && routines.length === 0 ? (
        <ListDetail
          label="Routines"
          listLabel="Routines"
          loading
          selected={null}
          onSelect={() => undefined}
          placeholder="Select a routine"
          list={() => null}
          detail={null}
        />
      ) : loadError && routines.length === 0 ? (
        <PanelEmpty
          title="Could not load routines"
          actions={
            <Button variant="quiet" size="sm" onClick={onRetry}>
              Try again
            </Button>
          }
        >
          {loadError}
        </PanelEmpty>
      ) : routines.length === 0 && mode === "new" ? (
        <div className="flex h-full min-h-0 flex-col px-pane">{detailNode}</div>
      ) : routines.length === 0 ? (
        <PanelEmpty
          title="No routines yet"
          actions={
            <Button variant="primary" size="sm" icon={Plus} onClick={openCreate}>
              New routine
            </Button>
          }
        >
          Schedule recurring work, listen for webhooks, or react to workspace events.
        </PanelEmpty>
      ) : (
        <ListDetail
          label="Routines"
          listLabel="Routines"
          placeholder="Select a routine to inspect it."
          selected={mode === "new" ? NEW_ROUTINE_ID : chosenId}
          onSelect={(id) => pick(id === NEW_ROUTINE_ID ? null : id)}
          detailFills={mode === "new" || mode === "edit"}
          listSemantics="own"
          detail={detailNode}
          list={(select) => (
            <ul ref={listRef} aria-label="Routines" className="flex flex-col gap-0.5">
              {routines.map((r) => {
                const eventText = r.trigger_kind === "event" ? routineEventSummary(r.event_filter) : undefined;
                const summary = routineScheduleSummary(r, eventText);
                const desc = [summary, !r.enabled ? "Paused" : null].filter(Boolean).join(" · ");
                return (
                  <li key={r.id} data-routine-row={r.id}>
                    <ListRow
                      size="lg"
                      selected={current?.id === r.id && mode !== "new"}
                      leading={<Glyph icon={routineIcon(r.trigger_kind)} size={14} className="text-fg-3" />}
                      title={r.name}
                      tip={r.name}
                      description={desc}
                      meta={r.last_status ? <RunStatusGlyph status={r.last_status} label /> : undefined}
                      onClick={() => select(r.id)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        />
      )}
    </Panel>
  );
}

/**
 * Native Octo panel for a single Bot's configuration, routines, and library.
 * Always renders each section inside a standard `<Panel>` frame (omitting `ViewTabs` when `hideTabs` is true).
 * Loads strictly the active section's data and code chunk (keeping Config and Routines free of Library/Markdown overhead).
 */
export function BotConfigPanel(props: BotConfigPanelProps) {
  const { bot, view, tab, onViewChange, hideTabs, onDeleted, onEditRoutineInChat } = props;
  const bots = useBots();
  const [lightbox, setLightbox] = useState<LightboxMedia | null>(null);
  const [routinesError, setRoutinesError] = useState<string | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const { loadRoutines, loadLibrary } = bots;
  const hasRoutines = bot.id in bots.state.routinesByBot;
  const hasLibrary = bot.id in bots.state.libraryByBot;

  const fetchRoutines = useCallback(() => {
    setRoutinesError(null);
    void loadRoutines(bot.id).catch((e: unknown) => setRoutinesError(errorMessage(e)));
  }, [bot.id, loadRoutines]);

  const fetchLibrary = useCallback(() => {
    setLibraryError(null);
    void loadLibrary(bot.id).catch((e: unknown) => setLibraryError(errorMessage(e)));
  }, [bot.id, loadLibrary]);

  useEffect(() => {
    let live = true;
    if (view === "routines" && !hasRoutines) {
      void loadRoutines(bot.id).then(
        () => {
          if (live) setRoutinesError(null);
        },
        (e: unknown) => {
          if (live) setRoutinesError(errorMessage(e));
        },
      );
    } else if (view === "library" && !hasLibrary) {
      void loadLibrary(bot.id).then(
        () => {
          if (live) setLibraryError(null);
        },
        (e: unknown) => {
          if (live) setLibraryError(errorMessage(e));
        },
      );
    }
    return () => {
      live = false;
    };
  }, [bot.id, view, hasRoutines, hasLibrary, loadRoutines, loadLibrary]);

  const library = bots.state.libraryByBot[bot.id] ?? EMPTY_LIBRARY;
  const viewsNode = hideTabs ? undefined : <ViewTabs label="Bot sections" options={CONFIG_TABS} value={view} onChange={onViewChange} />;

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col">
      {view === "config" ? (
        <BotConfigForm key={bot.id} bot={bot} views={viewsNode} onDeleted={onDeleted} />
      ) : view === "routines" ? (
        <BotRoutinesView
          key={bot.id}
          bot={bot}
          loading={!hasRoutines && routinesError === null}
          loadError={routinesError}
          onRetry={fetchRoutines}
          views={viewsNode}
          onEditInChat={onEditRoutineInChat}
        />
      ) : (
        <Suspense
          fallback={
            <Panel
              name="bot-library"
              title={`${bot.name} — ${BOT_SECTION_TABS.library.label}`}
              lead={<BotPanelPurpose section="library" />}
              views={viewsNode}
              column="measure"
            >
              <PanelBody>
                <div className={PANEL_COLUMN}>
                  <SkeletonList count={5} size="lg" twoLine />
                </div>
              </PanelBody>
            </Panel>
          }
        >
          <BotLibraryTab
            bot={bot}
            library={library}
            loading={!hasLibrary && libraryError === null}
            loadError={libraryError}
            onRetry={fetchLibrary}
            tab={tab}
            views={viewsNode}
            onOpenMedia={setLightbox}
          />
        </Suspense>
      )}
      {lightbox && (
        <Suspense fallback={null}>
          <MediaLightbox media={lightbox} onClose={() => setLightbox(null)} />
        </Suspense>
      )}
    </div>
  );
}

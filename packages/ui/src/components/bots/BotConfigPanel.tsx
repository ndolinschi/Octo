import type {
  AccessMode,
  Bot,
  BotAvatarColor,
  BotAvatarIcon,
  BotLibraryItem,
  BotRoutine,
  BotRoutineNotifyOn,
  BotRoutineRunStatus,
  BotRoutineTriggerKind,
  BotUnattendedPolicy,
} from "@octo/agent-client";
import { Clock, Plus, Square, Trash2, Webhook, X, Zap } from "lucide-react";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import { ACCESS_DETAIL, ACCESS_LABEL, ACCESS_MODES } from "../../lib/access";
import { errorMessage } from "../../lib/format";
import { afterBotDeleted } from "../../lib/route";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { useNav } from "../../state/nav";
import type { TabId } from "../../state/workspace/layout";
import { Button } from "../primitives/Button";
import { Checkbox } from "../primitives/Checkbox";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { FieldRow } from "../primitives/FieldRow";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { Panel, PanelBody, PanelEmpty } from "../primitives/Panel";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Segmented, type Segment } from "../primitives/Segmented";
import { Select, type SelectOption } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";
import { ViewTabs, type ViewTab } from "../primitives/ViewTabs";
import { BotAvatarPicker } from "../shared/BotAvatar";
import { ModelPicker } from "../shared/ModelPicker";
import { formatByteSize } from "./libraryGroups";
import type { LightboxMedia } from "./MediaLightbox";
import { ROUTINE_EVENT_TYPES, isRoutineEventType, routineEventFilter, routineEventSummary, type BotRoutineEventType } from "./routineEvents";

const BotLibraryTab = lazy(() => import("./BotLibraryTab").then((m) => ({ default: m.BotLibraryTab })));
const MediaLightbox = lazy(() => import("./MediaLightbox").then((m) => ({ default: m.MediaLightbox })));
const RoutineDetailSheet = lazy(() => import("./RoutineDetailSheet").then((m) => ({ default: m.RoutineDetailSheet })));

const EMPTY_LIBRARY: BotLibraryItem[] = [];
const ACCESS_SEGMENTS: readonly Segment<AccessMode>[] = ACCESS_MODES.map((m) => ({ id: m, label: ACCESS_LABEL[m], title: ACCESS_DETAIL[m] }));

export type BotConfigTab = "config" | "routines" | "library";

const CONFIG_TABS: readonly ViewTab<BotConfigTab>[] = [
  { id: "config", label: "Config" },
  { id: "routines", label: "Routines" },
  { id: "library", label: "Library" },
];

const UNATTENDED_SEGMENTS: readonly Segment<BotUnattendedPolicy>[] = [
  { id: "draft_only", label: "Draft only" },
  { id: "supervised", label: "Ask first" },
  { id: "autopilot", label: "Autopilot" },
];

const UNATTENDED_LABEL: Record<BotUnattendedPolicy, string> = {
  draft_only: "Draft only",
  supervised: "Ask first",
  autopilot: "Autopilot",
};

const ROUTINE_STATUS_LABEL: Record<BotRoutineRunStatus, string> = {
  succeeded: "Succeeded",
  failed: "Failed",
  running: "Running",
  queued: "Queued",
  skipped_rate_limit: "Rate limited",
};

const TRIGGER_SEGMENTS: readonly Segment<BotRoutineTriggerKind>[] = [
  { id: "cron", label: "Schedule" },
  { id: "webhook", label: "Webhook" },
  { id: "event", label: "Event" },
];

const NOTIFY_SEGMENTS: readonly Segment<BotRoutineNotifyOn>[] = [
  { id: "changes_only", label: "Changes only" },
  { id: "always", label: "Always" },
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

function BotConfigForm(props: { bot: Bot; onDeleted?: (() => void) | undefined }) {
  const { bot } = props;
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
  const [busyAction, setBusyAction] = useState<"temp" | "stop" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const nameId = useId();
  const charterId = useId();
  const pinId = useId();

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
    setLinked((prev) => (on ? (prev.includes(projectId) ? prev : [...prev, projectId]) : prev.filter((id) => id !== projectId)));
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
    setError(null);
    try {
      await bots.updateBot(bot.id, { pinned });
    } catch (e) {
      setError(errorMessage(e));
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

  return (
    <div data-bot-config-root className="@container flex h-full min-h-0 flex-1 flex-col">
      <PanelBody fade className="min-h-0 flex-1">
        <div data-bot-config-panel className="mx-auto flex w-full max-w-settings-page flex-col gap-6 px-4 pt-6 pb-8 max-sm:px-2 max-sm:pt-3">
          {error && <Notice tone="error">{error}</Notice>}
          {notice && <Notice tone="success">{notice}</Notice>}

          <section className="flex flex-col gap-1">
            <SectionHeader level="caption" line="tight">Identity</SectionHeader>
            <div className="flex flex-col gap-4 border-t border-line pt-3">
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
          </section>

          <section className="flex flex-col gap-1">
            <SectionHeader level="caption" line="tight">Execution</SectionHeader>
            <div className="flex flex-col gap-4 border-t border-line pt-3">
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
                    id: "bot-permissions",
                    label: "Permissions",
                    hint: `${ACCESS_DETAIL[accessMode]}.`,
                    control: (
                      <Segmented<AccessMode> label="Permissions" options={ACCESS_SEGMENTS} value={accessMode} onChange={setAccessMode} />
                    ),
                  },
                  {
                    id: "bot-unattended",
                    label: "Unattended routines",
                    hint: "Applies when routines run on a schedule, webhook, or workspace event.",
                    control: (
                      <Segmented<BotUnattendedPolicy>
                        label="Unattended routines"
                        options={UNATTENDED_SEGMENTS}
                        value={unattended}
                        onChange={setUnattended}
                      />
                    ),
                  },
                ]}
              />
            </div>
          </section>

          <section className="flex flex-col gap-1">
            <SectionHeader level="caption" line="tight">Sidebar</SectionHeader>
            <div className="flex items-center justify-between gap-4 border-t border-line pt-3">
              <label htmlFor={pinId} className="min-w-0 text-sm leading-5 text-fg-2">
                Pin in sidebar
                <span className="mt-0.5 block text-xs text-fg-3">Keep this bot near the top of the Bots list.</span>
              </label>
              <Switch id={pinId} label="Pin in sidebar" checked={bot.pinned} onChange={(next) => void handleTogglePin(next)} />
            </div>
          </section>

          <section className="flex flex-col gap-1">
            <SectionHeader level="caption" line="tight">Linked projects</SectionHeader>
            {availableProjects.length === 0 ? (
              <p className="border-t border-line pt-3 text-xs text-fg-3">No projects available to link yet.</p>
            ) : (
              <div className="grid grid-cols-1 gap-2 border-t border-line pt-3 @min-[640px]:grid-cols-2">
                {availableProjects.map((project) => (
                  <Checkbox key={project.id} checked={linked.includes(project.id)} onChange={(on) => toggleProject(project.id, on)} label={project.name} />
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-1">
            <SectionHeader level="caption" line="tight">Workspace</SectionHeader>
            <div className="flex flex-col divide-y divide-line border-t border-line">
              {computer && (
                <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-xs text-fg-2" title={computer.workspace_path}>
                      {computer.workspace_path}
                    </p>
                    <p className="mt-0.5 text-xs text-fg-3 tabular-nums">
                      {formatByteSize(computer.disk_used_bytes)} used · {computer.active_procs} active {computer.active_procs === 1 ? "process" : "processes"}
                    </p>
                  </div>
                  <Button variant="secondary" size="sm" loading={busyAction === "temp"} onClick={() => void handleCleanTemp()}>
                    Clean temp
                  </Button>
                </div>
              )}
              {(bot.state === "working" || bot.state === "waiting") && (
                <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-fg">Active turn</p>
                    <p className="text-xs text-fg-3">Stop this bot&apos;s current turn before deleting or resetting.</p>
                  </div>
                  <Button variant="secondary" size="sm" icon={Square} loading={busyAction === "stop"} onClick={() => void handleStop()}>
                    Stop bot
                  </Button>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-fg">Delete bot</p>
                  <p className="text-xs text-fg-3">Removes this bot, its routines, and its library index.</p>
                </div>
                <Button
                  variant="danger"
                  size="sm"
                  icon={Trash2}
                  disabled={bot.state === "working" || bot.state === "waiting"}
                  onClick={() => setConfirmDelete(true)}
                >
                  Delete bot
                </Button>
              </div>
            </div>
          </section>
        </div>
      </PanelBody>

      {dirty && (
        <div data-bot-config-dirty className="shrink-0 border-t border-line bg-panel px-pane py-3">
          <div className="mx-auto flex w-full max-w-settings-page items-center justify-between gap-2 px-4 max-sm:px-2">
            <span className="text-xs text-fg-2">Unsaved changes</span>
            <div className="flex items-center gap-2">
              <Button variant="quiet" size="sm" disabled={saving} onClick={resetDraft}>
                Discard
              </Button>
              <Button variant="primary" size="sm" loading={saving} onClick={() => void handleSave()}>
                Save changes
              </Button>
            </div>
          </div>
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
                <Button variant="quiet" size="sm" onClick={() => setConfirmDelete(false)}>
                  Cancel
                </Button>
                <Button variant="danger" size="sm" autoFocus loading={busyAction === "delete"} onClick={() => void handleDelete()}>
                  Delete bot
                </Button>
              </>
            }
          >
            {(bot.state === "working" || bot.state === "waiting") && <Notice tone="warn">Stop this bot before deleting it.</Notice>}
          </Dialog>
        )}
      </Presence>
    </div>
  );
}

function BotRoutinesView(props: { bot: Bot; onEditInChat?: ((prompt: string) => void) | undefined }) {
  const { bot, onEditInChat } = props;
  const bots = useBots();
  const routines = bots.state.routinesByBot[bot.id] ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [initialSecret, setInitialSecret] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [trigger, setTrigger] = useState<BotRoutineTriggerKind>("cron");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [notifyOn, setNotifyOn] = useState<BotRoutineNotifyOn>("changes_only");
  const [instruction, setInstruction] = useState("");
  const [eventType, setEventType] = useState<BotRoutineEventType>("bot.turn_finished");
  const [eventBot, setEventBot] = useState("");
  const [saving, setSaving] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const routineNameId = useId();
  const routineCronId = useId();
  const routineInstructionId = useId();
  const routineEventId = useId();
  const routineEventBotId = useId();
  const eventTypeOptions = useMemo<SelectOption[]>(() => ROUTINE_EVENT_TYPES.map((e) => ({ value: e.id, label: e.label })), []);
  // A bot's own events never start its own routines (harness rule), so it is not offered as a filter.
  const eventBotOptions = useMemo<SelectOption[]>(
    () => [{ value: "", label: "Any other bot" }, ...bots.state.bots.filter((b) => b.id !== bot.id).map((b) => ({ value: b.slug, label: b.name }))],
    [bots.state.bots, bot.id],
  );
  const eventBotLabel = ROUTINE_EVENT_TYPES.find((e) => e.id === eventType)?.botLabel ?? "Bot";

  const selectedRoutine: BotRoutine | undefined = selectedId ? routines.find((r) => r.id === selectedId) : undefined;

  const openCreate = () => {
    setCreateError(null);
    setCreating(true);
  };

  const closeCreate = () => {
    setCreateError(null);
    setCreating(false);
  };

  const handleCreate = async () => {
    const cleanName = name.trim();
    const cleanInstruction = instruction.trim();
    if (!cleanName || !cleanInstruction) {
      setCreateError("Name and instructions are required.");
      return;
    }
    setSaving(true);
    setCreateError(null);
    try {
      const res = await bots.createRoutine(bot.id, {
        name: cleanName,
        instruction: cleanInstruction,
        trigger_kind: trigger,
        ...(trigger === "cron" ? { cron_expr: cronExpr.trim() || "0 9 * * 1-5" } : {}),
        ...(trigger === "event" ? { event_filter: routineEventFilter(eventType, eventBot) } : {}),
        notify_on: notifyOn,
        enabled: true,
      });
      setCreating(false);
      setName("");
      setInstruction("");
      setSelectedId(res.routine.id);
      setInitialSecret(res.webhook_secret ?? null);
    } catch (e) {
      setCreateError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {routines.length === 0 ? (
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
        <PanelBody fade className="min-h-0 flex-1">
          <div className="mx-auto flex w-full max-w-settings-page flex-col gap-2 px-4 pt-4 pb-6 max-sm:px-2 max-sm:pt-2">
            <SectionHeader
              inset
              aside={
                <Button variant="secondary" size="sm" icon={Plus} onClick={openCreate}>
                  New routine
                </Button>
              }
            >
              Routines ({routines.length})
            </SectionHeader>
            {listError && (
              <div className="px-2">
                <Notice tone="error">{listError}</Notice>
              </div>
            )}

            <ul className="flex flex-col gap-0.5">
              {routines.map((r) => {
                const statusLabel = r.last_status ? ROUTINE_STATUS_LABEL[r.last_status] : null;
                const when = r.trigger_kind === "event" ? routineEventSummary(r.event_filter) : r.schedule_summary || r.cron_expr;
                const meta = [when, statusLabel].filter(Boolean).join(" · ");
                return (
                  <li key={r.id} data-routine-row={r.id}>
                    <ListRow
                      size="lg"
                      leading={<Glyph icon={routineIcon(r.trigger_kind)} size={14} className="text-fg-3" />}
                      title={r.name}
                      description={meta}
                      trailingShown
                      trailing={
                        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- stops Switch press from also opening the routine detail sheet
                        <div className="pr-1" onClick={(e) => e.stopPropagation()}>
                          <Switch
                            label={`Enable ${r.name}`}
                            checked={r.enabled}
                            onChange={(enabled) => {
                              setListError(null);
                              void bots.updateRoutine(bot.id, r.id, { enabled }).catch((e: unknown) => setListError(errorMessage(e)));
                            }}
                          />
                        </div>
                      }
                      onClick={() => {
                        setInitialSecret(null);
                        setSelectedId(r.id);
                      }}
                    />
                  </li>
                );
              })}
            </ul>
          </div>
        </PanelBody>
      )}

      <Presence show={selectedRoutine !== undefined}>
        {selectedRoutine && (
          <Suspense fallback={null}>
            <RoutineDetailSheet
              key={selectedRoutine.id}
              bot={bot}
              routine={selectedRoutine}
              initialSecret={initialSecret}
              onClose={() => {
                setSelectedId(null);
                setInitialSecret(null);
              }}
              onEditInChat={(prompt) => {
                setSelectedId(null);
                setInitialSecret(null);
                onEditInChat?.(prompt);
              }}
            />
          </Suspense>
        )}
      </Presence>

      <Presence show={creating}>
        {creating && (
          <Dialog
            title="New routine"
            description={`Runs on ${bot.name} under its unattended policy (${UNATTENDED_LABEL[bot.unattended_policy]}).`}
            onClose={closeCreate}
            footer={
              <>
                <Button variant="quiet" size="sm" onClick={closeCreate}>
                  Cancel
                </Button>
                <Button variant="primary" size="sm" loading={saving} onClick={() => void handleCreate()}>
                  Create routine
                </Button>
              </>
            }
          >
            <div className="flex flex-col gap-3">
              {createError && <Notice tone="error">{createError}</Notice>}
              <Field label="Name" htmlFor={routineNameId}>
                <TextField id={routineNameId} value={name} onChange={(e) => setName(e.target.value)} placeholder="Weekday morning brief" data-autofocus="" />
              </Field>
              <Field label="Trigger">
                <Segmented<BotRoutineTriggerKind> label="Trigger kind" options={TRIGGER_SEGMENTS} value={trigger} onChange={setTrigger} />
              </Field>
              {trigger === "cron" && (
                <Field label="Cron schedule" htmlFor={routineCronId} hint="5-field cron expression (minute hour day month weekday).">
                  <TextField id={routineCronId} value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} placeholder="0 9 * * 1-5" />
                </Field>
              )}
              {trigger === "event" && (
                <>
                  <Field label="When" htmlFor={routineEventId}>
                    <Select
                      id={routineEventId}
                      size="sm"
                      label="Event"
                      value={eventType}
                      options={eventTypeOptions}
                      onChange={(v) => {
                        if (isRoutineEventType(v)) setEventType(v);
                      }}
                    />
                  </Field>
                  <Field label={eventBotLabel} htmlFor={routineEventBotId} hint="This bot's own events never start its routines.">
                    <Select id={routineEventBotId} size="sm" label={eventBotLabel} value={eventBot} options={eventBotOptions} onChange={setEventBot} />
                  </Field>
                </>
              )}
              <Field label="Notify">
                <Segmented<BotRoutineNotifyOn> label="Notify on" options={NOTIFY_SEGMENTS} value={notifyOn} onChange={setNotifyOn} />
              </Field>
              <Field label="Instructions" htmlFor={routineInstructionId}>
                <TextArea
                  id={routineInstructionId}
                  value={instruction}
                  onChange={(e) => setInstruction(e.target.value)}
                  rows={4}
                  placeholder="What should this bot check or produce when the routine runs?"
                />
              </Field>
            </div>
          </Dialog>
        )}
      </Presence>
    </div>
  );
}

/**
 * Native Octo panel for a single Bot's configuration, routines, and library.
 * Loads strictly the active section's data and code chunk (keeping Config and Routines free of Library/Markdown overhead).
 */
export function BotConfigPanel(props: BotConfigPanelProps) {
  const { bot, view, tab, onViewChange, hideTabs, onDeleted, onEditRoutineInChat } = props;
  const bots = useBots();
  const [lightbox, setLightbox] = useState<LightboxMedia | null>(null);
  const { loadRoutines, loadLibrary } = bots;
  const hasRoutines = bot.id in bots.state.routinesByBot;
  const hasLibrary = bot.id in bots.state.libraryByBot;

  useEffect(() => {
    if (view === "routines" && !hasRoutines) {
      void loadRoutines(bot.id).catch(() => undefined);
    } else if (view === "library" && !hasLibrary) {
      void loadLibrary(bot.id).catch(() => undefined);
    }
  }, [bot.id, view, hasRoutines, hasLibrary, loadRoutines, loadLibrary]);

  const library = bots.state.libraryByBot[bot.id] ?? EMPTY_LIBRARY;

  const body = (
    <>
      {view === "config" ? (
        <BotConfigForm key={bot.id} bot={bot} onDeleted={onDeleted} />
      ) : view === "routines" ? (
        <BotRoutinesView bot={bot} onEditInChat={onEditRoutineInChat} />
      ) : (
        <Suspense
          fallback={
            <div className="p-4">
              <SkeletonList count={4} size="md" />
            </div>
          }
        >
          <BotLibraryTab bot={bot} library={library} tab={tab} onOpenMedia={setLightbox} />
        </Suspense>
      )}
      {lightbox && (
        <Suspense fallback={null}>
          <MediaLightbox media={lightbox} onClose={() => setLightbox(null)} />
        </Suspense>
      )}
    </>
  );

  if (hideTabs) {
    return <div className="relative flex min-h-0 flex-1 flex-col">{body}</div>;
  }

  return (
    <Panel name="bot-config" title={bot.name} views={<ViewTabs label="Bot sections" options={CONFIG_TABS} value={view} onChange={onViewChange} />}>
      {body}
    </Panel>
  );
}

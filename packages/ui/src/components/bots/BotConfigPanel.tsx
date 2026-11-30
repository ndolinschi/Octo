import type { AccessMode, Bot, BotRoutine, BotRoutineNotifyOn, BotRoutineRunStatus, BotRoutineTriggerKind, BotUnattendedPolicy } from "@octo/agent-client";
import { Clock, Plus, Square, Trash2, Webhook, X, Zap } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ACCESS_DETAIL, ACCESS_LABEL, ACCESS_MODES } from "../../lib/access";
import { errorMessage } from "../../lib/format";
import { PANEL_COLUMN } from "../../lib/panelColumn";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { Checkbox } from "../primitives/Checkbox";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { Panel, PanelBody, PanelEmpty } from "../primitives/Panel";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Segmented, type Segment } from "../primitives/Segmented";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";
import { ViewTabs, type ViewTab } from "../primitives/ViewTabs";
import { ModelPicker } from "../shared/ModelPicker";
import { BotLibraryTab } from "./BotLibraryTab";
import { formatByteSize } from "./libraryGroups";
import { MediaLightbox, type LightboxMedia } from "./MediaLightbox";
import { RoutineDetailSheet } from "./RoutineDetailSheet";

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
  onViewChange(view: BotConfigTab): void;
  /** When hosted inside `BotTabView`, the parent renders the unified `Chat | Config | Routines | Library` header. */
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
  const [name, setName] = useState(bot.name);
  const [charter, setCharter] = useState(bot.charter);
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
    setModel((v) => (v === prev.model ? bot.model : v));
    setAccessMode((v) => (v === prev.access_mode ? bot.access_mode : v));
    setUnattended((v) => (v === prev.unattended_policy ? bot.unattended_policy : v));
    setLinked((v) => (sameStringSet(v, prev.linked_projects) ? bot.linked_projects : v));
  }, [bot]);

  const availableProjects = useMemo(() => (projects ?? []).filter((p) => p.id !== "__bots__"), [projects]);

  const dirty =
    name.trim() !== bot.name ||
    charter !== bot.charter ||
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
      props.onDeleted?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyAction(null);
    }
  };

  const computer = bots.state.computer;

  return (
    <div data-bot-config-root className="flex h-full min-h-0 flex-1 flex-col">
      <PanelBody fade className="min-h-0 flex-1">
        <div data-bot-config-panel className={`flex flex-col gap-6 px-2 pt-3 pb-4 ${PANEL_COLUMN}`}>
          {error && <Notice tone="error">{error}</Notice>}
          {notice && <Notice tone="success">{notice}</Notice>}

          <section className="flex flex-col gap-2">
            <SectionHeader level="caption">Identity</SectionHeader>
            <div className="flex flex-col gap-4 border-t border-line pt-3">
              <Field label="Name" htmlFor={nameId}>
                <TextField id={nameId} value={name} onChange={(e) => setName(e.target.value)} placeholder="Bot name" />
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

          <section className="flex flex-col gap-2">
            <SectionHeader level="caption">Execution</SectionHeader>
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
              <Field label="Permissions" hint={`${ACCESS_DETAIL[accessMode]}.`}>
                <Segmented<AccessMode>
                  label="Permissions"
                  options={ACCESS_MODES.map((m) => ({ id: m, label: ACCESS_LABEL[m], title: ACCESS_DETAIL[m] }))}
                  value={accessMode}
                  onChange={setAccessMode}
                />
              </Field>
              <Field label="Unattended routines" hint="Applies when routines run on a schedule, webhook, or workspace event.">
                <Segmented<BotUnattendedPolicy> label="Unattended routines" options={UNATTENDED_SEGMENTS} value={unattended} onChange={setUnattended} />
              </Field>
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <SectionHeader level="caption">Sidebar</SectionHeader>
            <div className="flex items-center justify-between gap-4 border-t border-line pt-3">
              <label htmlFor={pinId} className="min-w-0 text-sm text-fg">
                Pin in sidebar
                <span className="block text-xs text-fg-3">Keep this bot near the top of the Bots list.</span>
              </label>
              <Switch id={pinId} label="Pin in sidebar" checked={bot.pinned} onChange={(next) => void handleTogglePin(next)} />
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <SectionHeader level="caption">Linked projects</SectionHeader>
            {availableProjects.length === 0 ? (
              <p className="border-t border-line pt-3 text-xs text-fg-3">No projects available to link yet.</p>
            ) : (
              <div className="flex flex-col gap-2 border-t border-line pt-3">
                {availableProjects.map((project) => (
                  <Checkbox key={project.id} checked={linked.includes(project.id)} onChange={(on) => toggleProject(project.id, on)} label={project.name} />
                ))}
              </div>
            )}
          </section>

          <section className="flex flex-col gap-2">
            <SectionHeader level="caption">Workspace</SectionHeader>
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
          <div className={`flex items-center justify-between gap-2 px-2 ${PANEL_COLUMN}`}>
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
  const [saving, setSaving] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const routineNameId = useId();
  const routineCronId = useId();
  const routineInstructionId = useId();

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
          <div className={`flex flex-col gap-2 pt-2 ${PANEL_COLUMN}`}>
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
                const meta = [r.schedule_summary || r.cron_expr, statusLabel].filter(Boolean).join(" · ");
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
 * Composes strictly monochrome Octo primitives (`Panel`, `ViewTabs`, `Field`, `Segmented`, `ModelPicker`, `Switch`, `ListRow`).
 */
export function BotConfigPanel(props: BotConfigPanelProps) {
  const { bot, view, onViewChange, hideTabs, onDeleted, onEditRoutineInChat } = props;
  const bots = useBots();
  const [lightbox, setLightbox] = useState<LightboxMedia | null>(null);
  const { loadBotDetail, loadLibrary } = bots;

  useEffect(() => {
    void loadBotDetail(bot.id).catch(() => undefined);
    void loadLibrary(bot.id).catch(() => undefined);
  }, [bot.id, loadBotDetail, loadLibrary]);

  const library = bots.state.libraryByBot[bot.id] ?? [];

  const body = (
    <>
      {view === "config" ? (
        <BotConfigForm key={bot.id} bot={bot} onDeleted={onDeleted} />
      ) : view === "routines" ? (
        <BotRoutinesView bot={bot} onEditInChat={onEditRoutineInChat} />
      ) : (
        <BotLibraryTab bot={bot} library={library} onOpenMedia={setLightbox} />
      )}
      <MediaLightbox media={lightbox} onClose={() => setLightbox(null)} />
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

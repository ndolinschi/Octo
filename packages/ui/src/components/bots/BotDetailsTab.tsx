import type { Bot, BotComputerStatus, BotHandoff, BotHandoffStatus, BotRoutine, BotRoutineNotifyOn, BotRoutineTriggerKind } from "@octo/agent-client";
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Clock, FolderGit2, Monitor, Plus, Settings, Sparkles, Webhook, Zap } from "lucide-react";
import { useId, useState } from "react";
import { cn } from "../../lib/cn";
import { CLOCK_MINUTE_MS } from "../../lib/constants";
import { errorMessage, formatRelative, middleTruncate } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { Card } from "../primitives/Card";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SectionHeader } from "../primitives/SectionHeader";
import { Segmented } from "../primitives/Segmented";
import { Spinner } from "../primitives/Status";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";
import { RoutineDetailSheet } from "./RoutineDetailSheet";

export type BotDetailsTabProps = {
  bot: Bot;
  routines: BotRoutine[];
  handoffs: BotHandoff[];
  computer: BotComputerStatus | null;
  onRunPrompt(prompt: string): void;
  onOpenBot(botId: string): void;
  onOpenSettings(): void;
  onOpenComputer(): void;
};

const TRIGGER_ICON = {
  cron: Clock,
  webhook: Webhook,
  event: Zap,
} as const;

const HANDOFF_STATUS_LABEL: Record<BotHandoffStatus, string> = {
  pending: "Pending",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
};

function computerStatusMeta(computer: BotComputerStatus | null): { label: string; dot: string; tone: string; waking: boolean } {
  if (!computer) return { label: "Idle", dot: "bg-fg-3", tone: "text-fg-3", waking: false };
  switch (computer.state) {
    case "waking":
      return { label: "Waking up…", dot: "bg-accent", tone: "text-accent", waking: true };
    case "active":
      return {
        label: computer.active_procs > 0 ? `Active · ${computer.active_procs} running` : "Active",
        dot: "bg-ok",
        tone: "text-ok",
        waking: false,
      };
    case "error":
      return { label: "Error", dot: "bg-err", tone: "text-err", waking: false };
    case "idle":
      return { label: "Idle", dot: "bg-fg-3", tone: "text-fg-3", waking: false };
  }
}

function CreateRoutineDialog(props: { bot: Bot; onClose(): void; onCreated(routine: BotRoutine, secret?: string): void; onAskInChat(prompt: string): void }) {
  const bots = useBots();
  const idPrefix = useId();
  const [name, setName] = useState("");
  const [triggerKind, setTriggerKind] = useState<BotRoutineTriggerKind>("cron");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [scheduleSummary, setScheduleSummary] = useState("Weekdays at 9:00 AM");
  const [instruction, setInstruction] = useState("");
  const [notifyOn, setNotifyOn] = useState<BotRoutineNotifyOn>("always");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = name.trim().length > 0 && instruction.trim().length > 0 && !saving;

  const submit = async () => {
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const res = await bots.createRoutine(props.bot.id, {
        name: name.trim(),
        instruction: instruction.trim(),
        trigger_kind: triggerKind,
        ...(triggerKind === "cron" && cronExpr.trim() ? { cron_expr: cronExpr.trim() } : {}),
        ...(scheduleSummary.trim() ? { schedule_summary: scheduleSummary.trim() } : {}),
        notify_on: notifyOn,
        enabled: true,
      });
      props.onCreated(res.routine, res.webhook_secret);
    } catch (e) {
      setError(errorMessage(e));
      setSaving(false);
    }
  };

  return (
    <Dialog
      title="New routine"
      description={`Scheduled or triggered task for ${props.bot.name}`}
      width="md"
      onClose={props.onClose}
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          <Button
            variant="quiet"
            size="sm"
            icon={Sparkles}
            className="mr-auto"
            onClick={() => {
              props.onAskInChat("Create a routine to ");
              props.onClose();
            }}
          >
            Draft in chat
          </Button>
          <Button variant="secondary" size="sm" disabled={saving} onClick={props.onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!canSubmit} loading={saving} onClick={() => void submit()}>
            Create routine
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {error && (
          <Notice tone="error" form="line">
            {error}
          </Notice>
        )}
        <Field label="Name" htmlFor={`${idPrefix}-name`}>
          <TextField id={`${idPrefix}-name`} size="sm" placeholder="Morning workspace brief" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>

        <Field label="Trigger">
          <Segmented
            label="Trigger kind"
            size="sm"
            value={triggerKind}
            onChange={(next) => {
              setTriggerKind(next);
              if (next === "webhook" && scheduleSummary === "Weekdays at 9:00 AM") {
                setScheduleSummary("On incoming webhook");
              } else if (next === "event" && scheduleSummary === "Weekdays at 9:00 AM") {
                setScheduleSummary("On workspace event");
              } else if (next === "cron" && (scheduleSummary === "On incoming webhook" || scheduleSummary === "On workspace event")) {
                setScheduleSummary("Weekdays at 9:00 AM");
              }
            }}
            options={[
              { id: "cron", label: "Cron" },
              { id: "webhook", label: "Webhook" },
              { id: "event", label: "Event" },
            ]}
          />
        </Field>

        {triggerKind === "cron" && (
          <div className="grid gap-3 @min-[520px]/dialog:grid-cols-2">
            <Field label="Cron expression" htmlFor={`${idPrefix}-cron`}>
              <TextField
                id={`${idPrefix}-cron`}
                size="sm"
                className="font-mono text-xs"
                placeholder="0 9 * * 1-5"
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
              />
            </Field>
            <Field label="Schedule summary" htmlFor={`${idPrefix}-summary`}>
              <TextField
                id={`${idPrefix}-summary`}
                size="sm"
                placeholder="Weekdays at 9:00 AM"
                value={scheduleSummary}
                onChange={(e) => setScheduleSummary(e.target.value)}
              />
            </Field>
          </div>
        )}

        <Field label="Instruction" htmlFor={`${idPrefix}-instruction`}>
          <TextArea
            id={`${idPrefix}-instruction`}
            rows={4}
            placeholder="Describe what the bot should check, summarize, or draft each time this routine runs."
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
        </Field>

        <Field label="Notify">
          <Segmented<BotRoutineNotifyOn>
            label="Notification preference"
            size="sm"
            value={notifyOn}
            onChange={setNotifyOn}
            options={[
              { id: "always", label: "Always" },
              { id: "changes_only", label: "Only on changes" },
            ]}
          />
        </Field>
      </div>
    </Dialog>
  );
}

/** Details tab of the Bot Inspector: Suggested actions, Routines, Bot's computer card, Handoffs & Links, and Settings footer. */
export function BotDetailsTab(props: BotDetailsTabProps) {
  const { bot, routines, handoffs, computer, onRunPrompt, onOpenBot, onOpenSettings, onOpenComputer } = props;
  const { projects } = useApp();
  const bots = useBots();
  const now = useNow(true, CLOCK_MINUTE_MS);

  const [hiddenSuggested, setHiddenSuggested] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [routineError, setRoutineError] = useState<string | null>(null);
  const [selectedRoutine, setSelectedRoutine] = useState<{ id: string; secret?: string } | null>(null);
  const [creatingRoutine, setCreatingRoutine] = useState(false);

  const suggested = bot.suggested_actions ?? [];
  const activeRoutine = selectedRoutine ? (routines.find((r) => r.id === selectedRoutine.id) ?? null) : null;
  const compMeta = computerStatusMeta(computer);

  const projectMap = new Map((projects ?? []).map((p) => [p.id, p]));
  const botMap = new Map(bots.state.bots.map((b) => [b.id, b]));
  const linkedProjects = bot.linked_projects.map((id) => ({
    id,
    name: projectMap.get(id)?.name ?? id,
  }));
  const recentHandoffs = handoffs.slice(0, 5);

  const handleToggleRoutine = async (routine: BotRoutine, next: boolean) => {
    setTogglingId(routine.id);
    setRoutineError(null);
    try {
      await bots.updateRoutine(bot.id, routine.id, { enabled: next });
    } catch (e) {
      setRoutineError(errorMessage(e));
    } finally {
      setTogglingId(null);
    }
  };

  return (
    <div data-bot-details className="flex flex-col gap-4 px-pane pt-2 pb-4">
      {!hiddenSuggested && suggested.length > 0 && (
        <section className="flex flex-col gap-1">
          <SectionHeader
            as="h3"
            inset
            line="tight"
            aside={
              <Button variant="quiet" size="xs" onClick={() => setHiddenSuggested(true)}>
                Hide
              </Button>
            }
          >
            Suggested
          </SectionHeader>
          <div className="flex flex-col gap-1">
            {suggested.map((action) => (
              <ListRow
                key={action.id}
                size="md"
                className="bg-raised"
                leading={<Glyph icon={Sparkles} size={14} className="text-accent" />}
                title={action.label}
                {...(action.description ? { description: action.description } : {})}
                trailingShown
                trailing={<Glyph icon={ChevronRight} size={14} className="mr-1 text-fg-3" />}
                onClick={() => onRunPrompt(action.prompt)}
              />
            ))}
          </div>
        </section>
      )}

      <section className="flex flex-col gap-1">
        <SectionHeader as="h3" inset line="tight" aside={<IconButton icon={Plus} size="xs" label="Add routine" onClick={() => setCreatingRoutine(true)} />}>
          Routines
        </SectionHeader>
        {routineError && (
          <div className="px-2">
            <Notice tone="error" form="line">
              {routineError}
            </Notice>
          </div>
        )}
        {routines.length === 0 ? (
          <Card surface="raised" padding="md" className="mx-1">
            <div className="flex flex-col items-start gap-2">
              <p className="text-xs text-fg-3">No routines yet</p>
              <Button variant="secondary" size="xs" icon={Sparkles} onClick={() => onRunPrompt("Set up a routine to ")}>
                Ask in chat to set a routine
              </Button>
            </div>
          </Card>
        ) : (
          <div className="flex flex-col gap-0.5">
            {routines.map((r) => (
              <div key={r.id} data-routine-row={r.id}>
                <ListRow
                  size="md"
                  leading={<Glyph icon={TRIGGER_ICON[r.trigger_kind]} size={14} className={r.enabled ? "text-fg-2" : "text-fg-3"} />}
                  title={r.name}
                  description={r.enabled ? r.schedule_summary || r.cron_expr || r.trigger_kind : "Paused"}
                  onClick={() => setSelectedRoutine({ id: r.id })}
                  trailingShown
                  trailing={
                    <Switch
                      checked={r.enabled}
                      disabled={togglingId === r.id}
                      label={`Toggle ${r.name}`}
                      onChange={(next) => void handleToggleRoutine(r, next)}
                    />
                  }
                />
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-1">
        <SectionHeader as="h3" inset line="tight">
          Computer
        </SectionHeader>
        <Card data-computer-card surface="raised" padding="none" className="mx-1">
          <ListRow
            size="lg"
            leading={
              <span className="relative grid size-4 place-items-center text-fg-2">
                <Glyph icon={Monitor} size={16} />
                <span aria-hidden className={cn("absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-raised", compMeta.dot)} />
              </span>
            }
            title="Bot's computer"
            description={
              <span className="flex items-center gap-1.5">
                {compMeta.waking && <Spinner size="xs" className="text-accent" />}
                <span className={compMeta.tone}>{compMeta.label}</span>
              </span>
            }
            trailingShown
            trailing={<Glyph icon={ChevronRight} size={14} className="mr-1 text-fg-3" />}
            onClick={onOpenComputer}
          />
          {computer?.workspace_path && (
            <div className="border-t border-line px-card py-1.5">
              <p className="truncate font-mono text-xs text-fg-3" title={computer.workspace_path}>
                {middleTruncate(computer.workspace_path, 38)}
              </p>
            </div>
          )}
        </Card>
      </section>

      <section className="flex flex-col gap-1">
        <SectionHeader as="h3" inset line="tight">
          Handoffs &amp; Links
        </SectionHeader>

        {linkedProjects.length > 0 && (
          <div className="flex flex-col gap-0.5">
            {linkedProjects.map((project) => (
              <ListRow key={project.id} size="sm" tone="quiet" leading={<Glyph icon={FolderGit2} size={14} />} title={project.name} meta="Project" />
            ))}
          </div>
        )}

        {recentHandoffs.length > 0 && (
          <div className="flex flex-col gap-0.5">
            {recentHandoffs.map((h) => {
              const outgoing = h.from_bot_id === bot.id;
              const peerId = outgoing ? h.to_bot_id : h.from_bot_id;
              const peerName = (outgoing ? h.to_bot_name : h.from_bot_name) ?? botMap.get(peerId)?.name ?? peerId;
              const direction = outgoing ? "To" : "From";
              return (
                <ListRow
                  key={h.id}
                  size="md"
                  leading={<Glyph icon={outgoing ? ArrowUpRight : ArrowDownLeft} size={14} className="text-fg-3" />}
                  title={h.title}
                  description={`${direction} ${peerName} · ${HANDOFF_STATUS_LABEL[h.status]}`}
                  meta={formatRelative(h.updated_at, now)}
                  onClick={() => onOpenBot(peerId)}
                />
              );
            })}
          </div>
        )}

        {linkedProjects.length === 0 && recentHandoffs.length === 0 && <p className="px-2 py-1 text-xs text-fg-3">No linked projects or handoffs yet.</p>}
      </section>

      <div className="border-t border-line pt-3">
        <Button variant="quiet" size="sm" icon={Settings} fullWidth onClick={onOpenSettings}>
          Configure in Settings
        </Button>
      </div>

      <Presence show={activeRoutine !== null}>
        {activeRoutine && (
          <RoutineDetailSheet
            key={activeRoutine.id}
            bot={bot}
            routine={activeRoutine}
            initialSecret={selectedRoutine?.secret ?? null}
            onClose={() => setSelectedRoutine(null)}
            onEditInChat={onRunPrompt}
          />
        )}
      </Presence>

      <Presence show={creatingRoutine}>
        {creatingRoutine && (
          <CreateRoutineDialog
            bot={bot}
            onClose={() => setCreatingRoutine(false)}
            onAskInChat={onRunPrompt}
            onCreated={(routine, secret) => {
              setCreatingRoutine(false);
              if (secret) {
                setSelectedRoutine({ id: routine.id, secret });
              } else {
                setSelectedRoutine({ id: routine.id });
              }
            }}
          />
        )}
      </Presence>
    </div>
  );
}

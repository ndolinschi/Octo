import type { AccessMode, Bot, BotAvatarColor, BotAvatarIcon, BotRole, BotUnattendedPolicy } from "@octo/agent-client";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { useId, useMemo, useState, type JSX, type SyntheticEvent } from "react";
import { ACCESS_DETAIL, ACCESS_LABEL, ACCESS_MODES } from "../../lib/access";
import { errorMessage } from "../../lib/format";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { Checkbox } from "../primitives/Checkbox";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Segmented } from "../primitives/Segmented";
import { Select, type SelectOption } from "../primitives/Select";
import { TextArea, TextField } from "../primitives/TextField";
import { BotAvatarPicker } from "./BotAvatar";
import { ModelPicker } from "./ModelPicker";

export type BotEditorSheetProps = {
  open: boolean;
  bot?: Bot | null | undefined;
  onClose(): void;
  onSaved?: ((bot: Bot) => void) | undefined;
};

const BLANK_TEMPLATE = "__blank__";

const UNATTENDED_OPTIONS: readonly SelectOption[] = [
  { value: "draft_only", label: "Draft & ask first", description: "Draft changes and ask before writing." },
  { value: "supervised", label: "Ask before writes", description: "Pause with an approval card for edits or side effects." },
  { value: "autopilot", label: "Autopilot judge", description: "Let the Autopilot judge evaluate routine steps." },
];

function isUnattendedPolicy(value: string): value is BotUnattendedPolicy {
  return value === "draft_only" || value === "supervised" || value === "autopilot";
}

/** Shared create/edit Bot dialog used by Settings → Bots and the sidebar Bots section. */
export function BotEditorSheet(props: BotEditorSheetProps): JSX.Element | null {
  return (
    <Presence show={props.open}>
      <BotEditorDialog key={props.bot?.id ?? "new"} bot={props.bot ?? null} onClose={props.onClose} onSaved={props.onSaved} />
    </Presence>
  );
}

function BotEditorDialog(props: { bot: Bot | null; onClose(): void; onSaved?: ((bot: Bot) => void) | undefined }) {
  const bots = useBots();
  const { projects } = useApp();
  const initial = props.bot;
  const editing = initial !== null;
  const defaultPolicy: BotUnattendedPolicy = bots.state.settings?.default_unattended_policy ?? "draft_only";

  const [templateId, setTemplateId] = useState<string | null>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [instructions, setInstructions] = useState(initial?.charter ?? "");
  const [avatarIcon, setAvatarIcon] = useState<BotAvatarIcon>(initial?.avatar_icon ?? "blob");
  const [avatarColor, setAvatarColor] = useState<BotAvatarColor>(initial?.avatar_color ?? "violet");
  const [model, setModel] = useState(initial?.model ?? "");
  const [accessMode, setAccessMode] = useState<AccessMode>(initial?.access_mode ?? "supervised");
  const [unattendedPolicy, setUnattendedPolicy] = useState<BotUnattendedPolicy>(initial?.unattended_policy ?? defaultPolicy);
  const [linkedProjects, setLinkedProjects] = useState<string[]>(initial?.linked_projects ?? []);
  const [pinned, setPinned] = useState<boolean>(initial?.pinned ?? true);
  const [canDelegate, setCanDelegate] = useState<boolean>(initial?.role === "hub");
  const [moreOpen, setMoreOpen] = useState<boolean>(false);
  const [submitted, setSubmitted] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const id = useId();

  const availableProjects = (projects ?? []).filter((p) => p.id !== bots.state.hostProjectId);
  const templates = bots.state.templates;

  const templateOptions = useMemo<SelectOption[]>(() => {
    return [
      { value: BLANK_TEMPLATE, label: "Blank bot" },
      ...templates.map((tpl) => ({
        value: tpl.id,
        label: tpl.name,
        description: tpl.summary,
      })),
    ];
  }, [templates]);

  const nameError = submitted && name.trim() === "" ? "Give the bot a name." : null;

  const handleTemplateChange = (value: string) => {
    if (value === BLANK_TEMPLATE) {
      setTemplateId(null);
      setName("");
      setInstructions("");
      setAvatarIcon("blob");
      setAvatarColor("violet");
      setAccessMode("supervised");
      setUnattendedPolicy(defaultPolicy);
      setCanDelegate(false);
      setError(null);
      return;
    }
    const tpl = templates.find((t) => t.id === value);
    if (!tpl) return;
    setTemplateId(tpl.id);
    setName(tpl.name);
    setInstructions(tpl.charter);
    setAvatarIcon(tpl.avatar_icon);
    setAvatarColor(tpl.avatar_color);
    setAccessMode(tpl.access_mode);
    setUnattendedPolicy(tpl.unattended_policy);
    setCanDelegate(tpl.role === "hub");
    setError(null);
  };

  const toggleProject = (projectId: string, checked: boolean) => {
    setLinkedProjects((prev) => {
      if (checked) return prev.includes(projectId) ? prev : [...prev, projectId];
      return prev.filter((pid) => pid !== projectId);
    });
  };

  const handleSubmit = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSubmitted(true);
    const trimmedName = name.trim();
    if (!trimmedName) {
      requestAnimationFrame(() => document.getElementById(`${id}-name`)?.focus());
      return;
    }
    setBusy(true);
    setError(null);
    const role: BotRole = canDelegate ? "hub" : "spoke";
    const trimmedModel = model.trim();
    try {
      const saved = editing
        ? await bots.updateBot(initial.id, {
            name: trimmedName,
            role,
            charter: instructions.trim(),
            avatar_icon: avatarIcon,
            avatar_color: avatarColor,
            model: trimmedModel,
            access_mode: accessMode,
            unattended_policy: unattendedPolicy,
            linked_projects: linkedProjects,
            pinned,
          })
        : await bots.createBot({
            name: trimmedName,
            role,
            charter: instructions.trim(),
            avatar_icon: avatarIcon,
            avatar_color: avatarColor,
            ...(templateId ? { template_id: templateId } : {}),
            ...(trimmedModel ? { model: trimmedModel } : {}),
            access_mode: accessMode,
            unattended_policy: unattendedPolicy,
            linked_projects: linkedProjects,
            pinned,
          });
      props.onSaved?.(saved);
      props.onClose();
    } catch (err) {
      setError(`${errorMessage(err).replace(/\.$/, "")}. Nothing was changed; try again.`);
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!initial) return;
    setBusy(true);
    setError(null);
    try {
      await bots.deleteBot(initial.id);
      props.onClose();
    } catch (err) {
      setError(`${errorMessage(err).replace(/\.$/, "")}. Stop any active turn and try again.`);
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  const moreSummary = [
    linkedProjects.length > 0 ? `${linkedProjects.length} linked ${linkedProjects.length === 1 ? "project" : "projects"}` : null,
    unattendedPolicy !== defaultPolicy ? UNATTENDED_OPTIONS.find((o) => o.value === unattendedPolicy)?.label : null,
    canDelegate ? "Coordinator" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <Dialog
      title={editing ? "Bot settings" : "New bot"}
      {...(editing ? { description: "Changes apply from the next request." } : {})}
      onClose={props.onClose}
      footer={
        confirmDelete ? (
          <>
            <p className="basis-full text-sm text-fg-2 max-[420px]:order-last max-[420px]:basis-auto sm:flex-1 sm:basis-0">
              Delete <span className="text-fg">{initial?.name}</span> and its routines? Shared workspace files stay on disk.
            </p>
            <Button variant="quiet" disabled={busy} onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" autoFocus loading={busy} disabled={busy} onClick={() => void handleDelete()}>
              Delete bot
            </Button>
          </>
        ) : (
          <>
            {editing && (
              <Button variant="danger" disabled={busy} className="min-[421px]:mr-auto min-[421px]:-ml-3" onClick={() => setConfirmDelete(true)}>
                Delete bot
              </Button>
            )}
            <Button variant="quiet" disabled={busy} onClick={props.onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form={id} loading={busy} disabled={busy}>
              {editing ? "Save changes" : "Create bot"}
            </Button>
          </>
        )
      }
    >
      <form id={id} onSubmit={(e) => void handleSubmit(e)} noValidate className="@container flex flex-col gap-6">
        <div className="grid gap-3">
          {!editing && templates.length > 0 && (
            <Field label="Start from" htmlFor={`${id}-template`}>
              <Select id={`${id}-template`} label="Start from" value={templateId ?? BLANK_TEMPLATE} options={templateOptions} onChange={handleTemplateChange} />
            </Field>
          )}

          <Field label="Avatar">
            <BotAvatarPicker icon={avatarIcon} color={avatarColor} onChangeIcon={setAvatarIcon} onChangeColor={setAvatarColor} disabled={busy} />
          </Field>

          <Field label="Name" htmlFor={`${id}-name`} error={nameError} errorId={`${id}-name-error`}>
            <TextField
              id={`${id}-name`}
              data-autofocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Release Watch"
              aria-required
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? `${id}-name-error` : undefined}
            />
          </Field>

          <Field
            label="Instructions"
            htmlFor={`${id}-instructions`}
            optional
            hint="What this bot owns and how it should report. The bot can also update its own instructions when asked."
          >
            <TextArea
              id={`${id}-instructions`}
              rows={3}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="e.g. Monitor release branches, verify CI checks, and post concise status briefs."
            />
          </Field>

          <Field label="Model">
            <div className="flex items-center gap-2">
              <ModelPicker
                variant="field"
                custom
                side="bottom"
                label="Model"
                value={model}
                tip={model ? undefined : "Model: Inherit default"}
                onChoose={setModel}
                className="flex-1"
              >
                {model ? undefined : "Inherit default"}
              </ModelPicker>
              {model && <IconButton icon={X} size="sm" label="Use default model" onClick={() => setModel("")} />}
            </div>
          </Field>
        </div>

        <div className="grid gap-3">
          <Field
            label="Permissions"
            hint={
              <span className="grid gap-0.5">
                {ACCESS_MODES.map((m) => (
                  <span key={m}>
                    <span className={m === accessMode ? "text-fg-2" : undefined}>{ACCESS_LABEL[m]}:</span> {ACCESS_DETAIL[m]}.
                  </span>
                ))}
              </span>
            }
          >
            <Segmented<AccessMode>
              label="Permissions"
              value={accessMode}
              onChange={setAccessMode}
              options={ACCESS_MODES.map((m) => ({ id: m, label: ACCESS_LABEL[m], title: ACCESS_DETAIL[m] }))}
            />
          </Field>
        </div>

        <div>
          <Button
            variant="quiet"
            iconEnd={moreOpen ? ChevronDown : ChevronRight}
            aria-expanded={moreOpen}
            className="-mt-1.5 -ml-3"
            onClick={() => setMoreOpen((v) => !v)}
          >
            Projects &amp; routine options
          </Button>
          <p className="text-xs text-fg-3">
            {!moreOpen && moreSummary ? moreSummary : "Unattended routine policy, linked project folders, sidebar pin, and delegation."}
          </p>

          {moreOpen && (
            <div className="mt-3 flex flex-col gap-4">
              <Field label="Unattended routines" htmlFor={`${id}-policy`}>
                <Select
                  id={`${id}-policy`}
                  label="Unattended routines"
                  value={unattendedPolicy}
                  options={UNATTENDED_OPTIONS}
                  onChange={(v) => {
                    if (isUnattendedPolicy(v)) setUnattendedPolicy(v);
                  }}
                />
              </Field>

              {availableProjects.length > 0 && (
                <fieldset className="flex flex-col gap-2">
                  <legend className="mb-1.5 text-sm text-fg-2">
                    Linked projects <span className="text-xs text-fg-3">optional</span>
                  </legend>
                  <p className="text-xs text-fg-3">Grant this bot access to selected project folders in addition to its shared workspace.</p>
                  <div className="flex max-h-40 flex-col gap-2 overflow-y-auto pt-1">
                    {availableProjects.map((project) => (
                      <Checkbox
                        key={project.id}
                        label={project.name}
                        description={project.description || undefined}
                        checked={linkedProjects.includes(project.id)}
                        onChange={(checked) => toggleProject(project.id, checked)}
                      />
                    ))}
                  </div>
                </fieldset>
              )}

              <div className="flex flex-col gap-3">
                <Checkbox label="Pin in sidebar" description="Keep this bot visible in the sidebar Bots list." checked={pinned} onChange={setPinned} />
                <Checkbox
                  label="Allow delegating to other bots"
                  description="Acts as the coordinator that can hand off scoped tasks to other bots."
                  checked={canDelegate}
                  onChange={setCanDelegate}
                />
              </div>
            </div>
          )}
        </div>

        {error && <Notice tone="error">{error}</Notice>}
      </form>
    </Dialog>
  );
}

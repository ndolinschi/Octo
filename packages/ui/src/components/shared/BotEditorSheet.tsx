import type { AccessMode, Bot, BotAvatarColor, BotAvatarIcon, BotRole, BotTemplate, BotUnattendedPolicy } from "@octo/agent-client";
import { BookOpen, Bot as BotIcon, Code2, Cpu, Globe, Mail, Radar, Shield, Sparkles, Terminal, type LucideIcon } from "lucide-react";
import { useId, useState, type JSX } from "react";
import { cn } from "../../lib/cn";
import { errorMessage } from "../../lib/format";
import { useApp } from "../../state/app";
import { useBots } from "../../state/bots";
import { BOT_AVATAR_COLORS, BOT_AVATAR_ICONS, BotAvatar } from "../primitives/BotAvatar";
import { Button } from "../primitives/Button";
import { Checkbox } from "../primitives/Checkbox";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { IconButton } from "../primitives/IconButton";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Segmented, type Segment } from "../primitives/Segmented";
import { Select, type SelectOption } from "../primitives/Select";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";

export type BotEditorSheetProps = {
  open: boolean;
  bot?: Bot | null | undefined;
  onClose(): void;
  onSaved?: ((bot: Bot) => void) | undefined;
};

const ICON_META: Record<BotAvatarIcon, { icon: LucideIcon; label: string }> = {
  bot: { icon: BotIcon, label: "Bot" },
  sparkles: { icon: Sparkles, label: "Sparkles" },
  code: { icon: Code2, label: "Code" },
  terminal: { icon: Terminal, label: "Terminal" },
  radar: { icon: Radar, label: "Radar" },
  globe: { icon: Globe, label: "Globe" },
  shield: { icon: Shield, label: "Shield" },
  mail: { icon: Mail, label: "Mail" },
  cpu: { icon: Cpu, label: "CPU" },
  book: { icon: BookOpen, label: "Book" },
};

const COLOR_META: Record<BotAvatarColor, { label: string; dot: string }> = {
  accent: { label: "Accent", dot: "bg-accent" },
  violet: { label: "Violet", dot: "bg-[#9a8cff]" },
  emerald: { label: "Emerald", dot: "bg-ok" },
  amber: { label: "Amber", dot: "bg-warn" },
  rose: { label: "Rose", dot: "bg-err" },
  cyan: { label: "Cyan", dot: "bg-[#4fb8b0]" },
  slate: { label: "Slate", dot: "bg-fg-3" },
};

const ROLE_OPTIONS: readonly Segment<BotRole>[] = [
  { id: "hub", label: "Hub" },
  { id: "spoke", label: "Spoke" },
];

const ACCESS_OPTIONS: readonly SelectOption[] = [
  { value: "supervised", label: "Supervised", description: "Ask before editing files or running shell commands." },
  { value: "accept_edits", label: "Accept edits", description: "Allow file edits automatically; ask before shell commands." },
  { value: "full", label: "Full access", description: "Allow file edits and commands without prompting." },
];

const UNATTENDED_OPTIONS: readonly SelectOption[] = [
  { value: "draft_only", label: "Draft & ask first", description: "Draft changes or reports and wait for approval before writes." },
  { value: "supervised", label: "Ask before writes", description: "Pause with an approval card for edits or external side effects." },
  { value: "autopilot", label: "Autopilot judge", description: "Let the Autopilot judge evaluate routine steps automatically." },
];

function isAccessMode(value: string): value is AccessMode {
  return value === "supervised" || value === "accept_edits" || value === "full";
}

function isUnattendedPolicy(value: string): value is BotUnattendedPolicy {
  return value === "draft_only" || value === "supervised" || value === "autopilot";
}

/** Shared create/edit Bot dialog used by Settings → Bots and the Bots workspace. */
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
  const hasHub = bots.state.bots.some((b) => b.role === "hub");

  const [templateId, setTemplateId] = useState<string | null>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [role, setRole] = useState<BotRole>(initial?.role ?? (hasHub ? "spoke" : "hub"));
  const [charter, setCharter] = useState(initial?.charter ?? "");
  const [avatarIcon, setAvatarIcon] = useState<BotAvatarIcon>(initial?.avatar_icon ?? "bot");
  const [avatarColor, setAvatarColor] = useState<BotAvatarColor>(initial?.avatar_color ?? "accent");
  const [accessMode, setAccessMode] = useState<AccessMode>(initial?.access_mode ?? "supervised");
  const [unattendedPolicy, setUnattendedPolicy] = useState<BotUnattendedPolicy>(initial?.unattended_policy ?? defaultPolicy);
  const [linkedProjects, setLinkedProjects] = useState<string[]>(initial?.linked_projects ?? []);
  const [pinned, setPinned] = useState<boolean>(initial?.pinned ?? true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameId = useId();
  const charterId = useId();
  const accessId = useId();
  const policyId = useId();
  const pinId = useId();

  const availableProjects = (projects ?? []).filter((p) => p.id !== bots.state.hostProjectId);
  const templates = bots.state.templates;
  const canSave = name.trim() !== "" && !busy;

  const applyTemplate = (tpl: BotTemplate) => {
    setTemplateId(tpl.id);
    setName(tpl.name);
    setRole(tpl.role);
    setCharter(tpl.charter);
    setAvatarIcon(tpl.avatar_icon);
    setAvatarColor(tpl.avatar_color);
    setAccessMode(tpl.access_mode);
    setUnattendedPolicy(tpl.unattended_policy);
    setError(null);
  };

  const toggleProject = (projectId: string, checked: boolean) => {
    setLinkedProjects((prev) => {
      if (checked) return prev.includes(projectId) ? prev : [...prev, projectId];
      return prev.filter((id) => id !== projectId);
    });
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    setBusy(true);
    setError(null);
    try {
      const saved = editing
        ? await bots.updateBot(initial.id, {
            name: trimmedName,
            role,
            charter: charter.trim(),
            avatar_icon: avatarIcon,
            avatar_color: avatarColor,
            access_mode: accessMode,
            unattended_policy: unattendedPolicy,
            linked_projects: linkedProjects,
            pinned,
          })
        : await bots.createBot({
            name: trimmedName,
            role,
            charter: charter.trim(),
            ...(templateId ? { template_id: templateId } : {}),
            avatar_icon: avatarIcon,
            avatar_color: avatarColor,
            access_mode: accessMode,
            unattended_policy: unattendedPolicy,
            linked_projects: linkedProjects,
            pinned,
          });
      props.onSaved?.(saved);
      props.onClose();
    } catch (e) {
      setError(`${errorMessage(e).replace(/\.$/, "")}. Nothing was changed; try again.`);
    } finally {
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
    } catch (e) {
      setError(`${errorMessage(e).replace(/\.$/, "")}. Stop any active turn and try again.`);
      setConfirmDelete(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={editing ? `Edit ${initial.name}` : "Add a bot"}
      description={
        editing
          ? "Update this bot's role, instructions, permissions, and linked projects."
          : "Create a persistent teammate with its own thread, routines, and workspace folder."
      }
      width="lg"
      onClose={props.onClose}
      footer={
        <>
          {editing && !confirmDelete && (
            <Button variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)} className="mr-auto">
              Delete bot
            </Button>
          )}
          <Button variant="quiet" disabled={busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!canSave} onClick={() => void handleSave()}>
            {editing ? "Save changes" : "Create bot"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!editing && templates.length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="text-xs text-fg-3">Starter templates</span>
            <div className="grid grid-cols-1 gap-2 @min-[520px]/dialog:grid-cols-2">
              {templates.map((tpl) => (
                <ListRow
                  key={tpl.id}
                  size="lg"
                  data-bot-template={tpl.id}
                  selected={templateId === tpl.id}
                  className={cn("rounded-md py-1.5", templateId !== tpl.id && "bg-raised")}
                  title={
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <BotAvatar icon={tpl.avatar_icon} color={tpl.avatar_color} role={tpl.role} size="sm" />
                      <span className="min-w-0 truncate font-medium">{tpl.name}</span>
                    </span>
                  }
                  description={tpl.summary}
                  meta={tpl.role === "hub" ? "Hub" : "Spoke"}
                  onClick={() => applyTemplate(tpl)}
                />
              ))}
            </div>
          </div>
        )}

        <div className="flex items-center gap-3 rounded-md bg-raised px-3 py-2.5">
          <BotAvatar icon={avatarIcon} color={avatarColor} role={role} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-base font-medium text-fg">{name.trim() || "Untitled bot"}</span>
              <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-panel px-2 text-xs text-fg-2">{role === "hub" ? "Hub" : "Spoke"}</span>
            </div>
            <p className="truncate text-xs text-fg-3">{charter.trim() || "Add a charter below to define this bot's responsibilities."}</p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 @min-[520px]/dialog:grid-cols-[minmax(0,1fr)_auto]">
          <Field label="Name" htmlFor={nameId}>
            <TextField id={nameId} data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Release Watch" />
          </Field>
          <Field label="Role" hint={role === "hub" ? "At most one Hub at a time." : "Receives handoffs from Hub."}>
            <Segmented<BotRole> label="Bot role" options={ROLE_OPTIONS} value={role} onChange={(v) => setRole(v)} />
          </Field>
        </div>

        <Field
          label="Charter"
          htmlFor={charterId}
          hint="Always-on instructions describing what this bot owns, how it reports, and what it should never do without asking."
        >
          <TextArea
            id={charterId}
            rows={4}
            value={charter}
            onChange={(e) => setCharter(e.target.value)}
            placeholder="Monitor release branches, verify CI checks, and post concise status briefs."
          />
        </Field>

        <Field label="Avatar icon">
          <div role="group" aria-label="Avatar icon" className="flex flex-wrap gap-1.5">
            {BOT_AVATAR_ICONS.map((id) => {
              const meta = ICON_META[id];
              return <IconButton key={id} icon={meta.icon} label={meta.label} size="md" pressed={avatarIcon === id} onClick={() => setAvatarIcon(id)} />;
            })}
          </div>
        </Field>

        <Field label="Avatar color">
          <div role="group" aria-label="Avatar color" className="flex flex-wrap gap-1.5">
            {BOT_AVATAR_COLORS.map((color) => {
              const meta = COLOR_META[color];
              return (
                <Button key={color} size="xs" variant="secondary" pressed={avatarColor === color} onClick={() => setAvatarColor(color)}>
                  <span aria-hidden className={cn("size-2.5 shrink-0 rounded-full", meta.dot)} />
                  <span>{meta.label}</span>
                </Button>
              );
            })}
          </div>
        </Field>

        <div className="grid grid-cols-1 gap-4 @min-[520px]/dialog:grid-cols-2">
          <Field label="Access mode" htmlFor={accessId}>
            <Select
              id={accessId}
              label="Access mode"
              value={accessMode}
              options={ACCESS_OPTIONS}
              onChange={(v) => {
                if (isAccessMode(v)) setAccessMode(v);
              }}
            />
          </Field>
          <Field label="Unattended routine policy" htmlFor={policyId}>
            <Select
              id={policyId}
              label="Unattended routine policy"
              value={unattendedPolicy}
              options={UNATTENDED_OPTIONS}
              onChange={(v) => {
                if (isUnattendedPolicy(v)) setUnattendedPolicy(v);
              }}
            />
          </Field>
        </div>

        <Field label="Linked Octo projects" optional hint="Grant this bot access to selected project folders in addition to its shared workspace.">
          {availableProjects.length === 0 ? (
            <p className="text-xs text-fg-3">No projects available to link yet.</p>
          ) : (
            <div className="flex flex-col gap-1.5 rounded-md bg-raised p-3">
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
          )}
        </Field>

        <div className="flex items-center justify-between gap-3 rounded-md bg-raised px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <label htmlFor={pinId} className="block text-sm text-fg">
              Pin to sidebar
            </label>
            <p className="text-xs text-fg-3">Keep this bot visible in the sidebar Bots list for quick access.</p>
          </div>
          <Switch id={pinId} label="Pin to sidebar" checked={pinned} onChange={setPinned} />
        </div>

        {editing && confirmDelete && (
          <Notice
            tone="warn"
            form="block"
            title={`Delete ${initial.name}?`}
            actions={
              <>
                <Button variant="danger" size="sm" loading={busy} onClick={() => void handleDelete()}>
                  Confirm delete
                </Button>
                <Button variant="quiet" size="sm" disabled={busy} onClick={() => setConfirmDelete(false)}>
                  Keep bot
                </Button>
              </>
            }
          >
            This permanently deletes the bot, its conversation thread, and its scheduled routines. Shared workspace files stay on disk.
          </Notice>
        )}

        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Dialog>
  );
}

import type { Bot, BotSkill } from "@octo/agent-client";
import { useId, useMemo, useState, type JSX } from "react";
import { errorMessage } from "../../lib/format";
import { useBots } from "../../state/bots";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { Select, type SelectOption } from "../primitives/Select";
import { Switch } from "../primitives/Switch";
import { TextArea, TextField } from "../primitives/TextField";

export type SkillEditorDialogProps = {
  open: boolean;
  skill?: BotSkill | null | undefined;
  bots: readonly Bot[];
  onClose(): void;
  onSaved?: ((skill: BotSkill) => void) | undefined;
};

/** Create or edit a shared bot skill (reusable markdown playbook). */
export function SkillEditorDialog(props: SkillEditorDialogProps): JSX.Element | null {
  return (
    <Presence show={props.open}>
      <SkillEditorInner key={props.skill?.id ?? "new"} skill={props.skill ?? null} bots={props.bots} onClose={props.onClose} onSaved={props.onSaved} />
    </Presence>
  );
}

function SkillEditorInner(props: { skill: BotSkill | null; bots: readonly Bot[]; onClose(): void; onSaved?: ((skill: BotSkill) => void) | undefined }) {
  const botsCtx = useBots();
  const initial = props.skill;
  const editing = initial !== null;

  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [scope, setScope] = useState(initial?.scope && initial.scope !== "global" ? initial.scope : "all");
  const [instructions, setInstructions] = useState(initial?.instructions_md ?? "");
  const [requiresApproval, setRequiresApproval] = useState(initial?.requires_approval ?? false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameId = useId();
  const descId = useId();
  const scopeId = useId();
  const instructionsId = useId();
  const approvalId = useId();

  const scopeOptions = useMemo<SelectOption[]>(() => {
    const base: SelectOption[] = [
      { value: "all", label: "All bots", description: "Available to every Hub and Spoke bot.", group: "Role scope" },
      { value: "hub", label: "Hub bot only", description: "Only the active Hub bot.", group: "Role scope" },
      { value: "spoke", label: "Spoke bots only", description: "Every Spoke bot.", group: "Role scope" },
    ];
    for (const bot of props.bots) {
      base.push({ value: bot.slug, label: bot.name, description: bot.role === "hub" ? "Hub bot" : "Spoke bot", group: "Specific bot" });
    }
    if (scope !== "" && !base.some((o) => o.value === scope)) {
      base.push({ value: scope, label: scope, group: "Custom" });
    }
    return base;
  }, [props.bots, scope]);

  const canSave = name.trim() !== "" && description.trim() !== "" && instructions.trim() !== "" && !busy;

  const handleSave = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const saved = editing
        ? await botsCtx.updateSkill(initial.id, {
            name: name.trim(),
            description: description.trim(),
            scope,
            instructions_md: instructions.trim(),
            requires_approval: requiresApproval,
          })
        : await botsCtx.createSkill({
            name: name.trim(),
            description: description.trim(),
            scope,
            instructions_md: instructions.trim(),
            requires_approval: requiresApproval,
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
      await botsCtx.deleteSkill(initial.id);
      props.onClose();
    } catch (e) {
      setError(`${errorMessage(e).replace(/\.$/, "")}. Try again.`);
      setConfirmDelete(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={editing ? `Edit ${initial.name}` : "Add a skill"}
      description="Shared skills are reusable markdown playbooks that bots and scheduled routines can follow."
      width="lg"
      onClose={props.onClose}
      footer={
        <>
          {editing && !confirmDelete && (
            <Button variant="danger" disabled={busy} onClick={() => setConfirmDelete(true)} className="mr-auto">
              Delete skill
            </Button>
          )}
          <Button variant="quiet" disabled={busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} disabled={!canSave} onClick={() => void handleSave()}>
            {editing ? "Save changes" : "Create skill"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 @min-[520px]/dialog:grid-cols-[minmax(0,1fr)_14rem]">
          <Field label="Name" htmlFor={nameId}>
            <TextField id={nameId} data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Weekly PR health" />
          </Field>
          <Field label="Scope" htmlFor={scopeId}>
            <Select id={scopeId} label="Skill scope" value={scope} options={scopeOptions} onChange={setScope} />
          </Field>
        </div>

        <Field label="Description" htmlFor={descId}>
          <TextField
            id={descId}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Checks open pull requests, flaky CI jobs, and stale review threads."
          />
        </Field>

        <Field label="Instructions (Markdown)" htmlFor={instructionsId} hint="Steps, checks, and output format injected when this skill runs.">
          <TextArea
            id={instructionsId}
            rows={8}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder={"# Playbook\n\n1. Inspect open PRs and CI status.\n2. Save a concise summary to Library."}
            className="font-mono"
          />
        </Field>

        <div className="flex items-center justify-between gap-3 rounded-md bg-raised px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <label htmlFor={approvalId} className="block text-sm text-fg">
              Require approval
            </label>
            <p className="text-xs text-fg-3">Ask for your confirmation before executing side-effecting steps from this skill.</p>
          </div>
          <Switch id={approvalId} label="Require approval" checked={requiresApproval} onChange={setRequiresApproval} />
        </div>

        {editing && confirmDelete && (
          <Notice
            tone="warn"
            form="block"
            title={`Delete "${initial.name}"?`}
            actions={
              <>
                <Button variant="danger" size="sm" loading={busy} onClick={() => void handleDelete()}>
                  Confirm delete
                </Button>
                <Button variant="quiet" size="sm" disabled={busy} onClick={() => setConfirmDelete(false)}>
                  Keep skill
                </Button>
              </>
            }
          >
            Routines linked to this skill will keep running their own instructions without the shared playbook.
          </Notice>
        )}

        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </Dialog>
  );
}

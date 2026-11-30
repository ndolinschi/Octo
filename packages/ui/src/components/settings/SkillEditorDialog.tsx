import type { Bot, BotSkill } from "@octo/agent-client";
import { useId, useMemo, useState, type JSX, type SyntheticEvent } from "react";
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

/** Create or edit a shared bot skill (reusable markdown instructions). */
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
  const initialScope = initial?.scope.trim();

  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [scope, setScope] = useState(initialScope && initialScope !== "global" ? initialScope : "all");
  const [instructions, setInstructions] = useState(initial?.instructions_md ?? "");
  const [requiresApproval, setRequiresApproval] = useState(initial?.requires_approval ?? false);
  const [submitted, setSubmitted] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const id = useId();

  const scopeOptions = useMemo<SelectOption[]>(() => {
    const base: SelectOption[] = [
      { value: "all", label: "All bots", description: "Available to every bot.", group: "Scope" },
      { value: "hub", label: "Coordinator only", description: "Only the coordinator bot.", group: "Scope" },
      { value: "spoke", label: "Other bots only", description: "Every bot except the coordinator.", group: "Scope" },
    ];
    for (const bot of props.bots) {
      base.push({
        value: bot.slug,
        label: bot.name,
        ...(bot.role === "hub" ? { description: "Coordinator" } : {}),
        group: "Specific bot",
      });
    }
    if (scope !== "" && !base.some((o) => o.value === scope)) {
      base.push({ value: scope, label: scope, group: "Custom" });
    }
    return base;
  }, [props.bots, scope]);

  const nameError = submitted && name.trim() === "" ? "Give the skill a name." : null;
  const descError = submitted && description.trim() === "" ? "Add a short description." : null;
  const instructionsError = submitted && instructions.trim() === "" ? "Add instructions for this skill." : null;

  const handleSubmit = async (e: SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSubmitted(true);
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    const trimmedInstructions = instructions.trim();
    if (!trimmedName || !trimmedDesc || !trimmedInstructions) {
      const firstInvalid = !trimmedName ? `${id}-name` : !trimmedDesc ? `${id}-desc` : `${id}-instructions`;
      requestAnimationFrame(() => document.getElementById(firstInvalid)?.focus());
      return;
    }
    setBusy(true);
    setError(null);
    const normalizedScope = scope.trim() || "all";
    try {
      const saved = editing
        ? await botsCtx.updateSkill(initial.id, {
            name: trimmedName,
            description: trimmedDesc,
            scope: normalizedScope,
            instructions_md: trimmedInstructions,
            requires_approval: requiresApproval,
          })
        : await botsCtx.createSkill({
            name: trimmedName,
            description: trimmedDesc,
            scope: normalizedScope,
            instructions_md: trimmedInstructions,
            requires_approval: requiresApproval,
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
      await botsCtx.deleteSkill(initial.id);
      props.onClose();
    } catch (err) {
      setError(`${errorMessage(err).replace(/\.$/, "")}. Try again.`);
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  return (
    <Dialog
      title={editing ? "Edit skill" : "New skill"}
      description="Reusable markdown instructions that bots and routines can follow."
      width="lg"
      onClose={props.onClose}
      footer={
        confirmDelete ? (
          <>
            <p className="basis-full text-sm text-fg-2 max-[420px]:order-last max-[420px]:basis-auto sm:flex-1 sm:basis-0">
              Delete <span className="text-fg">{initial?.name}</span>? Linked routines will keep running their own instructions.
            </p>
            <Button variant="quiet" disabled={busy} onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy} disabled={busy} onClick={() => void handleDelete()}>
              Delete skill
            </Button>
          </>
        ) : (
          <>
            {editing && (
              <Button
                variant="quiet"
                disabled={busy}
                className="text-err! hover:text-err! min-[421px]:mr-auto min-[421px]:-ml-3"
                onClick={() => setConfirmDelete(true)}
              >
                Delete skill
              </Button>
            )}
            <Button variant="quiet" disabled={busy} onClick={props.onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form={id} loading={busy} disabled={busy}>
              {editing ? "Save changes" : "Create skill"}
            </Button>
          </>
        )
      }
    >
      <form id={id} onSubmit={(e) => void handleSubmit(e)} noValidate className="@container flex flex-col gap-6">
        <div className="grid gap-3">
          <div className="grid grid-cols-1 gap-3 @min-[520px]/dialog:grid-cols-[minmax(0,1fr)_14rem]">
            <Field label="Name" htmlFor={`${id}-name`} error={nameError} errorId={`${id}-name-error`}>
              <TextField
                id={`${id}-name`}
                data-autofocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Weekly PR health"
                aria-required
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? `${id}-name-error` : undefined}
              />
            </Field>
            <Field label="Scope" htmlFor={`${id}-scope`}>
              <Select id={`${id}-scope`} label="Skill scope" value={scope} options={scopeOptions} onChange={setScope} />
            </Field>
          </div>

          <Field label="Description" htmlFor={`${id}-desc`} error={descError} errorId={`${id}-desc-error`}>
            <TextField
              id={`${id}-desc`}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Checks open pull requests, flaky CI jobs, and stale review threads."
              aria-required
              aria-invalid={descError ? true : undefined}
              aria-describedby={descError ? `${id}-desc-error` : undefined}
            />
          </Field>

          <Field
            label="Instructions (Markdown)"
            htmlFor={`${id}-instructions`}
            error={instructionsError}
            errorId={`${id}-instructions-error`}
            hint="Steps, checks, and output format injected when this skill runs."
          >
            <TextArea
              id={`${id}-instructions`}
              rows={8}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={"# Playbook\n\n1. Inspect open PRs and CI status.\n2. Save a concise summary to Library."}
              className="font-mono"
              aria-required
              aria-invalid={instructionsError ? true : undefined}
              aria-describedby={instructionsError ? `${id}-instructions-error` : undefined}
            />
          </Field>
        </div>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <label htmlFor={`${id}-approval`} className="block text-sm text-fg">
              Require approval
            </label>
            <p className="text-xs text-fg-3">Ask for confirmation before running side-effecting steps from this skill.</p>
          </div>
          <Switch id={`${id}-approval`} label="Require approval" checked={requiresApproval} onChange={setRequiresApproval} />
        </div>

        {error && <Notice tone="error">{error}</Notice>}
      </form>
    </Dialog>
  );
}

import type { BaseModeId, ModeSpec } from "@octo/agent-client";
import { useId } from "react";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { Notice } from "../primitives/Notice";
import { Select } from "../primitives/Select";
import { TextArea, TextField } from "../primitives/TextField";
import { slugifyModId } from "./modDraft";
import { ToolPolicyEditor } from "./ToolPolicyEditor";
import { useModDraft } from "./useModDraft";

const BASE_MODE_OPTIONS: readonly { value: BaseModeId; label: string }[] = [
  { value: "default", label: "Ask before edits (Default)" },
  { value: "accept_edits", label: "Accept edits" },
  { value: "plan", label: "Plan (read-only)" },
  { value: "bypass", label: "Bypass permissions" },
];

const ICON_OPTIONS = [
  { value: "", label: "Default (Sparkles)" },
  { value: "eye", label: "Eye (Review)" },
  { value: "book", label: "Book (Docs)" },
  { value: "flask", label: "Flask (Tests)" },
  { value: "code", label: "Code" },
  { value: "terminal", label: "Terminal" },
  { value: "wrench", label: "Wrench" },
  { value: "shield", label: "Shield" },
] as const;

export function ModEditorDialog(props: { initial?: ModeSpec; onClose(): void; onSave(spec: ModeSpec): Promise<void> }) {
  const editing = props.initial !== undefined;
  const id = useId();
  const {
    name,
    setName,
    modId,
    setModId,
    idTouched,
    setIdTouched,
    description,
    setDescription,
    baseMode,
    setBaseMode,
    icon,
    setIcon,
    systemPrompt,
    setSystemPrompt,
    model,
    setModel,
    acpMode,
    setAcpMode,
    rules,
    setRules,
    busy,
    error,
    submit,
  } = useModDraft(props.initial, props.onSave);

  return (
    <Dialog
      title={editing ? `Edit ${props.initial?.name ?? "mod"}` : "New mod"}
      description="Mods share the exact manifest modes[] schema and can be exported as a plugin .zip."
      width="lg"
      onClose={() => {
        if (!busy) props.onClose();
      }}
      footer={
        <>
          <Button variant="quiet" size="sm" disabled={busy} onClick={props.onClose}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" type="submit" form={id} loading={busy} disabled={busy}>
            {editing ? "Save mod" : "Create mod"}
          </Button>
        </>
      }
    >
      <form id={id} onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" htmlFor={`${id}-name`}>
            <TextField
              id={`${id}-name`}
              data-autofocus
              value={name}
              placeholder="e.g. Reviewer"
              onChange={(e) => {
                const next = e.target.value;
                setName(next);
                if (!idTouched) setModId(slugifyModId(next));
              }}
            />
          </Field>
          <Field label="ID" htmlFor={`${id}-id`}>
            <TextField
              id={`${id}-id`}
              value={modId}
              disabled={editing}
              placeholder="e.g. reviewer"
              className="font-mono"
              onChange={(e) => {
                setIdTouched(true);
                setModId(e.target.value);
              }}
            />
          </Field>
        </div>

        <Field label="Description" htmlFor={`${id}-desc`} optional>
          <TextField id={`${id}-desc`} value={description} placeholder="e.g. Read-only code review mode" onChange={(e) => setDescription(e.target.value)} />
        </Field>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Base mode" htmlFor={`${id}-base`}>
            <Select
              id={`${id}-base`}
              label="Base mode"
              value={baseMode}
              options={BASE_MODE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
              onChange={(v) => setBaseMode(v as BaseModeId)}
            />
          </Field>
          <Field label="Icon" htmlFor={`${id}-icon`} optional>
            <Select id={`${id}-icon`} label="Icon" value={icon} options={ICON_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} onChange={setIcon} />
          </Field>
        </div>

        {baseMode === "bypass" && (
          <Notice tone="warn" form="block" title="Bypass base mode">
            Switching a session into a bypass-based mod always requires explicit user confirmation.
          </Notice>
        )}

        <Field label="System prompt" htmlFor={`${id}-prompt`} optional>
          <TextArea
            id={`${id}-prompt`}
            rows={3}
            value={systemPrompt}
            placeholder="Instructions injected into the system prompt whenever this mod is active."
            onChange={(e) => setSystemPrompt(e.target.value)}
          />
        </Field>

        <ToolPolicyEditor rules={rules} setRules={setRules} />

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Model override" htmlFor={`${id}-model`} optional>
            <TextField id={`${id}-model`} value={model} placeholder="Optional model id" className="font-mono" onChange={(e) => setModel(e.target.value)} />
          </Field>
          <Field label="ACP mode override" htmlFor={`${id}-acp`} optional>
            <TextField
              id={`${id}-acp`}
              value={acpMode}
              placeholder="Optional native ACP mode id"
              className="font-mono"
              onChange={(e) => setAcpMode(e.target.value)}
            />
          </Field>
        </div>

        {error && <Notice tone="error">{error}</Notice>}
      </form>
    </Dialog>
  );
}

import type { BaseModeId, ModeSpec, ModeToolPolicy, ToolKind, ToolPolicyEntry } from "@octo/agent-client";
import { Plus, X } from "lucide-react";
import { useId, useState, type SyntheticEvent } from "react";
import { errorMessage } from "../../lib/format";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Field } from "../primitives/Field";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { Select } from "../primitives/Select";
import { TextArea, TextField } from "../primitives/TextField";

export type PolicyAction = "allow" | "ask" | "deny";

export type PolicyRuleRow = {
  key: number;
  action: PolicyAction;
  toolKind: ToolKind | "*";
  paths: string;
  reason: string;
};

const MOD_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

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

const ACTION_OPTIONS: readonly { value: PolicyAction; label: string }[] = [
  { value: "allow", label: "Allow" },
  { value: "ask", label: "Ask" },
  { value: "deny", label: "Deny" },
];

const TOOL_KIND_OPTIONS: readonly { value: ToolKind | "*"; label: string }[] = [
  { value: "*", label: "Any tool (*)" },
  { value: "read", label: "read" },
  { value: "write", label: "write" },
  { value: "edit", label: "edit" },
  { value: "exec", label: "exec" },
  { value: "fetch", label: "fetch" },
  { value: "search", label: "search" },
  { value: "other", label: "other" },
];

export function slugifyModId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[-_.]+$/g, "")
    .slice(0, 63);
}

export function policyToRuleRows(policy?: ModeToolPolicy): PolicyRuleRow[] {
  if (!policy) return [];
  const rows: PolicyRuleRow[] = [];
  let key = 1;
  const push = (action: PolicyAction, entries?: readonly ToolPolicyEntry[]) => {
    for (const entry of entries ?? []) {
      rows.push({
        key: key++,
        action,
        toolKind: entry.toolKind ?? "*",
        paths: (entry.paths ?? []).join(", "),
        reason: entry.reason ?? "",
      });
    }
  };
  push("allow", policy.allow);
  push("ask", policy.ask);
  push("deny", policy.deny);
  return rows;
}

export function ruleRowsToPolicy(rows: readonly PolicyRuleRow[]): ModeToolPolicy | undefined {
  const allow: ToolPolicyEntry[] = [];
  const ask: ToolPolicyEntry[] = [];
  const deny: ToolPolicyEntry[] = [];
  for (const row of rows) {
    const paths = row.paths
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const reason = row.reason.trim();
    const entry: ToolPolicyEntry = {
      toolKind: row.toolKind,
      ...(paths.length > 0 ? { paths } : {}),
      ...(reason ? { reason } : {}),
    };
    if (row.action === "allow") allow.push(entry);
    else if (row.action === "ask") ask.push(entry);
    else deny.push(entry);
  }
  if (allow.length === 0 && ask.length === 0 && deny.length === 0) return undefined;
  return {
    ...(allow.length > 0 ? { allow } : {}),
    ...(ask.length > 0 ? { ask } : {}),
    ...(deny.length > 0 ? { deny } : {}),
  };
}

export function validateModDraft(spec: ModeSpec): string | null {
  if (!spec.name.trim()) return "Enter a mod name.";
  if (spec.name.trim().length > 60) return "Mod name must be 60 characters or fewer.";
  if (!MOD_ID_RE.test(spec.id.trim())) return "Mod ID must start with a lowercase letter or digit and use only a-z, 0-9, '.', '_' or '-'.";
  if (spec.description && spec.description.length > 240) return "Description must be 240 characters or fewer.";
  return null;
}

export function ModEditorDialog(props: { initial?: ModeSpec; onClose(): void; onSave(spec: ModeSpec): Promise<void> }) {
  const editing = props.initial !== undefined;
  const id = useId();
  const [name, setName] = useState(props.initial?.name ?? "");
  const [modId, setModId] = useState(props.initial?.id ?? "");
  const [idTouched, setIdTouched] = useState(editing);
  const [description, setDescription] = useState(props.initial?.description ?? "");
  const [baseMode, setBaseMode] = useState<BaseModeId>(props.initial?.baseMode ?? "default");
  const [icon, setIcon] = useState(props.initial?.icon ?? "");
  const [systemPrompt, setSystemPrompt] = useState(props.initial?.systemPrompt ?? "");
  const [model, setModel] = useState(props.initial?.model ?? "");
  const [acpMode, setAcpMode] = useState(props.initial?.acpMode ?? "");
  const [rules, setRules] = useState<PolicyRuleRow[]>(() => policyToRuleRows(props.initial?.toolPolicy));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const addRule = (preset?: Partial<Omit<PolicyRuleRow, "key">>) => {
    setRules((cur) => [
      ...cur,
      {
        key: Math.max(0, ...cur.map((r) => r.key)) + 1,
        action: preset?.action ?? "deny",
        toolKind: preset?.toolKind ?? "write",
        paths: preset?.paths ?? "",
        reason: preset?.reason ?? "",
      },
    ]);
  };

  const updateRule = (key: number, patch: Partial<PolicyRuleRow>) => {
    setRules((cur) => cur.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };

  const removeRule = (key: number) => {
    setRules((cur) => cur.filter((r) => r.key !== key));
  };

  const submit = async (e: SyntheticEvent) => {
    e.preventDefault();
    const policy = ruleRowsToPolicy(rules);
    const trimmedDesc = description.trim();
    const trimmedPrompt = systemPrompt.trim();
    const trimmedIcon = icon.trim();
    const trimmedModel = model.trim();
    const trimmedAcp = acpMode.trim();
    const spec: ModeSpec = {
      id: modId.trim(),
      name: name.trim(),
      baseMode,
      ...(trimmedIcon ? { icon: trimmedIcon } : {}),
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
      ...(trimmedPrompt ? { systemPrompt: trimmedPrompt } : {}),
      ...(policy ? { toolPolicy: policy } : {}),
      ...(trimmedModel ? { model: trimmedModel } : {}),
      ...(trimmedAcp ? { acpMode: trimmedAcp } : {}),
    };
    const invalid = validateModDraft(spec);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await props.onSave(spec);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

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

        <fieldset className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <legend className="text-sm text-fg-2">
              Tool policy <span className="text-xs text-fg-3">more specific paths override broad rules; tie-break deny &gt; ask &gt; allow</span>
            </legend>
            <Button variant="quiet" size="sm" icon={Plus} onClick={() => addRule()}>
              Add rule
            </Button>
          </div>
          {rules.length === 0 ? (
            <p className="rounded-md bg-raised px-3 py-2 text-xs text-fg-3">No extra tool rules. Unmatched tools inherit the base mode.</p>
          ) : (
            <div className="flex flex-col gap-2">
              {rules.map((r, idx) => (
                <div key={r.key} data-policy-rule={idx} className="grid items-center gap-2 rounded-md bg-raised p-2 sm:grid-cols-[100px_124px_1fr_1fr_auto]">
                  <Select
                    size="sm"
                    label={`Rule ${idx + 1} action`}
                    value={r.action}
                    options={ACTION_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                    onChange={(v) => updateRule(r.key, { action: v as PolicyAction })}
                  />
                  <Select
                    size="sm"
                    label={`Rule ${idx + 1} tool kind`}
                    value={r.toolKind}
                    options={TOOL_KIND_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                    onChange={(v) => updateRule(r.key, { toolKind: v as ToolKind | "*" })}
                  />
                  <TextField
                    size="sm"
                    aria-label={`Rule ${idx + 1} path globs`}
                    value={r.paths}
                    placeholder="Paths (e.g. *.md, *_test.*)"
                    className="font-mono"
                    onChange={(e) => updateRule(r.key, { paths: e.target.value })}
                  />
                  <TextField
                    size="sm"
                    aria-label={`Rule ${idx + 1} reason`}
                    value={r.reason}
                    placeholder="Reason (optional)"
                    onChange={(e) => updateRule(r.key, { reason: e.target.value })}
                  />
                  <IconButton icon={X} size="xs" label={`Remove rule ${idx + 1}`} onClick={() => removeRule(r.key)} />
                </div>
              ))}
            </div>
          )}
        </fieldset>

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

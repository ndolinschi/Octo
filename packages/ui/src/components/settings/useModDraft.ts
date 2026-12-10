import type { BaseModeId, ModeSpec } from "@octo/agent-client";
import { useState, type SyntheticEvent } from "react";
import { errorMessage } from "../../lib/format";
import { policyToRuleRows, ruleRowsToPolicy, validateModDraft, type PolicyRuleRow } from "./modDraft";

/** The mod editor's form state and submit: builds a trimmed `ModeSpec`, validates it, and reports save errors. */
export function useModDraft(initial: ModeSpec | undefined, onSave: (spec: ModeSpec) => Promise<void>) {
  const editing = initial !== undefined;
  const [name, setName] = useState(initial?.name ?? "");
  const [modId, setModId] = useState(initial?.id ?? "");
  const [idTouched, setIdTouched] = useState(editing);
  const [description, setDescription] = useState(initial?.description ?? "");
  const [baseMode, setBaseMode] = useState<BaseModeId>(initial?.baseMode ?? "default");
  const [icon, setIcon] = useState(initial?.icon ?? "");
  const [systemPrompt, setSystemPrompt] = useState(initial?.systemPrompt ?? "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [acpMode, setAcpMode] = useState(initial?.acpMode ?? "");
  const [rules, setRules] = useState<PolicyRuleRow[]>(() => policyToRuleRows(initial?.toolPolicy));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      await onSave(spec);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return {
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
  };
}

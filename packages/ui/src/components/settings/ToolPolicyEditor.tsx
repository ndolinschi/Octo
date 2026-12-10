import type { ToolKind } from "@octo/agent-client";
import { Plus, X } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Select } from "../primitives/Select";
import { TextField } from "../primitives/TextField";
import type { PolicyAction, PolicyRuleRow } from "./modDraft";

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

/** The mod editor's tool-policy rule list: add, edit and remove allow / ask / deny rows. */
export function ToolPolicyEditor({ rules, setRules }: { rules: readonly PolicyRuleRow[]; setRules: Dispatch<SetStateAction<PolicyRuleRow[]>> }) {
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

  return (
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
  );
}

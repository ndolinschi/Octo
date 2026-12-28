import type { ModeSpec, ModeToolPolicy, ToolKind, ToolPolicyEntry } from "@octo/agent-client";

export type PolicyAction = "allow" | "ask" | "deny";

export type PolicyRuleRow = {
  key: number;
  action: PolicyAction;
  toolKind: ToolKind | "*";
  paths: string;
  reason: string;
};

const MOD_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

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
  if (!spec.name.trim()) return "Enter a mode name.";
  if (spec.name.trim().length > 60) return "Mode name must be 60 characters or fewer.";
  if (!MOD_ID_RE.test(spec.id.trim())) return "Mode ID must start with a lowercase letter or digit and use only a-z, 0-9, '.', '_' or '-'.";
  if (spec.description && spec.description.length > 240) return "Description must be 240 characters or fewer.";
  return null;
}

export function summarizeToolPolicy(policy?: ModeToolPolicy): string[] {
  if (!policy) return [];
  const parts: string[] = [];
  if (policy.allow?.length) parts.push(`${policy.allow.length} allow`);
  if (policy.ask?.length) parts.push(`${policy.ask.length} ask`);
  if (policy.deny?.length) parts.push(`${policy.deny.length} deny`);
  const globs = [...new Set([...(policy.allow ?? []), ...(policy.ask ?? []), ...(policy.deny ?? [])].flatMap((e) => e.paths ?? []))];
  if (globs.length > 0) {
    const shown = globs.slice(0, 3).join(", ");
    parts.push(globs.length > 3 ? `${shown} +${globs.length - 3}` : shown);
  }
  return parts;
}

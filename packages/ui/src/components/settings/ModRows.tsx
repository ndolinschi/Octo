import type { LocalModRecord, PluginModRecord } from "@octo/agent-client";
import { Download, Pencil, Puzzle, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { settingsHref } from "../../lib/route";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";
import { summarizeToolPolicy } from "./modDraft";

const BASE_LABELS: Record<string, string> = {
  default: "Ask before edits",
  accept_edits: "Accept edits",
  plan: "Plan",
  bypass: "Bypass",
};

const baseLabelOf = (baseMode: string | undefined) => BASE_LABELS[baseMode ?? "default"] ?? (baseMode || "Ask before edits");

export function LocalModRow(props: { mod: LocalModRecord; online: boolean; exportingId: string | null; onEdit(): void; onExport(): void; onDelete(): void }) {
  const { mod, online, exportingId } = props;
  const policySummary = summarizeToolPolicy(mod.toolPolicy);
  const baseLabel = baseLabelOf(mod.baseMode);
  return (
    <div data-local-mod-row={mod.id} className="flex flex-wrap items-start gap-3 px-settings-inset py-4">
      <span className="mt-0.5 grid size-5 shrink-0 place-items-center text-fg-2">
        <Glyph icon={Sparkles} size={16} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base/5 font-medium text-fg">{mod.name}</span>
          <span className="rounded-sm bg-raised px-1.5 py-0.5 font-mono text-xs text-fg-3">{mod.id}</span>
          <span className="rounded-full bg-raised px-2 py-0.5 text-xs text-fg-2 shadow-card">{baseLabel}</span>
        </div>
        {mod.description && <p className="max-w-[59ch] text-xs text-pretty text-fg-2">{mod.description}</p>}
        <p className="text-xs text-fg-3">
          {[...(mod.systemPrompt ? ["Custom prompt"] : []), ...policySummary, ...(mod.model ? [`Model: ${mod.model}`] : [])].join(" · ") ||
            "Inherits base mode rules"}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" icon={Pencil} disabled={!online} onClick={props.onEdit}>
          Edit
        </Button>
        <Button
          variant="secondary"
          size="sm"
          icon={Download}
          loading={exportingId === mod.id}
          disabled={!online || exportingId !== null}
          onClick={props.onExport}
        >
          Export .zip
        </Button>
        <Button variant="danger" size="sm" icon={Trash2} disabled={!online} onClick={props.onDelete}>
          Delete
        </Button>
      </div>
    </div>
  );
}

export function PluginModRow({ mod }: { mod: PluginModRecord }) {
  const policySummary = summarizeToolPolicy(mod.toolPolicy);
  const baseLabel = baseLabelOf(mod.baseMode);
  return (
    <div data-plugin-mod-row={mod.id} className="flex flex-wrap items-start gap-3 px-settings-inset py-4">
      <span className="mt-0.5 grid size-5 shrink-0 place-items-center text-fg-2">
        <Glyph icon={Puzzle} size={16} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base/5 font-medium text-fg">{mod.name}</span>
          <span className="rounded-sm bg-raised px-1.5 py-0.5 font-mono text-xs text-fg-3">{mod.pluginId}</span>
          <span className="rounded-full bg-raised px-2 py-0.5 text-xs text-fg-2 shadow-card">{baseLabel}</span>
        </div>
        {mod.description && <p className="max-w-[59ch] text-xs text-pretty text-fg-2">{mod.description}</p>}
        {policySummary.length > 0 && <p className="text-xs text-fg-3">{policySummary.join(" · ")}</p>}
      </div>
      <Button variant="quiet" size="sm" icon={SlidersHorizontal} onClick={() => (window.location.hash = settingsHref("plugins"))}>
        Manage plugin
      </Button>
    </div>
  );
}

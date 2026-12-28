import type { LocalModRecord, PluginModRecord } from "@octo/agent-client";
import { Download, Pencil, Puzzle, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { settingsHref } from "../../lib/route";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";
import { IconMenu } from "../primitives/IconMenu";
import { LeadingTile } from "../primitives/LeadingTile";
import { summarizeToolPolicy } from "./modDraft";
import { SettingsRow } from "./parts";

const BASE_LABELS: Record<string, string> = {
  default: "Ask before edits",
  accept_edits: "Accept edits",
  plan: "Plan",
  bypass: "Bypass permissions",
};

const baseLabelOf = (baseMode: string | undefined) => BASE_LABELS[baseMode ?? "default"] ?? (baseMode || "Ask before edits");

/** U9 (polish 2026-12): a neutral tag after a row's title (the base mode of a mod, "Default", "Asks first"): meta, never a tone. */
export function ModeTag({ children }: { children: ReactNode }) {
  return <span className="shrink-0 rounded-xs bg-raised px-1.5 py-0.5 text-xs leading-4 text-fg-3">{children}</span>;
}

/** The title of a mode row: its name (the id is the tooltip, U9: ids are not row text) and its tag. */
export function ModeTitle({ name, id, tag }: { name: string; id: string; tag?: ReactNode }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      <span title={id} className="min-w-0 break-words">
        {name}
      </span>
      {tag && <ModeTag>{tag}</ModeTag>}
    </span>
  );
}

/** A mod's two meta lines: its description, then what it changes (prompt, rules, model). */
function ModDescription({ description, facts }: { description?: string | undefined; facts: string }) {
  return (
    <>
      {description && <span className="block">{description}</span>}
      <span className="block">{facts}</span>
    </>
  );
}

/** I4 (polish 2026-12): a mod's glyph in a 32px tile, centred on the row's text. */
function ModTile({ icon }: { icon: typeof Sparkles }) {
  return (
    <LeadingTile>
      <Glyph icon={icon} size={16} />
    </LeadingTile>
  );
}

export function LocalModRow(props: { mod: LocalModRecord; online: boolean; exportingId: string | null; onEdit(): void; onExport(): void; onDelete(): void }) {
  const { mod, online, exportingId } = props;
  const policySummary = summarizeToolPolicy(mod.toolPolicy);
  const facts =
    [...(mod.systemPrompt ? ["Custom prompt"] : []), ...policySummary, ...(mod.model ? [`Model: ${mod.model}`] : [])].join(" · ") || "Inherits base mode rules";
  return (
    // S3/U9 (polish 2026-12): a settings row (its padding and right edge); Edit plus a "⋯" with Export and Delete, as the bot rows do.
    <div data-local-mod-row={mod.id}>
      <SettingsRow
        actionRow
        onActivate={props.onEdit}
        activateLabel={`Edit ${mod.name}`}
        leading={<ModTile icon={Sparkles} />}
        title={<ModeTitle name={mod.name} id={mod.id} tag={baseLabelOf(mod.baseMode)} />}
        description={<ModDescription description={mod.description} facts={facts} />}
        control={
          <>
            <Button variant="secondary" size="sm" icon={Pencil} disabled={!online} className="hidden sm:inline-flex" onClick={props.onEdit}>
              Edit
            </Button>
            <IconMenu
              label={`More actions for ${mod.name}`}
              items={[
                {
                  id: "export",
                  label: exportingId === mod.id ? "Exporting…" : "Export .zip",
                  icon: Download,
                  disabled: !online || exportingId !== null,
                  run: props.onExport,
                },
                { id: "delete", label: "Delete", icon: Trash2, disabled: !online, run: props.onDelete },
              ]}
            />
          </>
        }
      />
    </div>
  );
}

export function PluginModRow({ mod }: { mod: PluginModRecord }) {
  const policySummary = summarizeToolPolicy(mod.toolPolicy);
  return (
    <div data-plugin-mod-row={mod.id}>
      <SettingsRow
        leading={<ModTile icon={Puzzle} />}
        title={<ModeTitle name={mod.name} id={`${mod.pluginId} · ${mod.id}`} tag={baseLabelOf(mod.baseMode)} />}
        description={<ModDescription description={mod.description} facts={[`From ${mod.pluginId}`, ...policySummary].join(" · ")} />}
        control={
          // S3 (polish 2026-12): a boxed small button, so its right edge is the row's control edge like every other control.
          <Button variant="secondary" size="sm" icon={SlidersHorizontal} onClick={() => (window.location.hash = settingsHref("plugins"))}>
            Manage plugin
          </Button>
        }
      />
    </div>
  );
}

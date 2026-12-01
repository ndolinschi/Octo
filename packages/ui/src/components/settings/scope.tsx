import type { Project } from "@octo/agent-client";
import { Folder } from "lucide-react";
import { useId, useState } from "react";
import { ListFrame } from "../primitives/Card";
import { Glyph } from "../primitives/Glyph";
import { SectionHeader } from "../primitives/SectionHeader";
import { Select } from "../primitives/Select";
import { SELECT_W, SettingsRow } from "./parts";

/** The project chosen in any section's scope menu, kept while Settings is open, so every section opens on the same one. */
let remembered: string | null = null;

/** Projects in a stable order (by name): a list must not reorder while a person edits one of them (B11). */
export const byName = (a: Pick<Project, "name">, b: Pick<Project, "name">) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/**
 * B10: the one way per-project settings are chosen — a scope menu above the per-project groups (Models, Commands,
 * Memory, Budget). It starts on the project chosen last in Settings, else the one open in the app, else the first by name.
 */
export function useProjectScope(projects: readonly Project[], openProject: string | null) {
  const [pick, setPick] = useState<string | null>(() => remembered ?? openProject);
  const sorted = [...projects].sort(byName);
  const project = sorted.find((p) => p.id === pick) ?? sorted.find((p) => p.id === openProject) ?? sorted[0];
  const choose = (id: string) => {
    remembered = id;
    setPick(id);
  };
  return { sorted, project, choose };
}

/**
 * The scope menu: a distinct raised context-switcher bar ("Project scope" / "Scope") so global groups above are
 * unmistakably separated from per-project settings below. `extra` puts options before the projects (Models: the defaults).
 */
export function ScopeRow(props: {
  projects: readonly Project[];
  value: string;
  onChange(id: string): void;
  description: string;
  extra?: readonly { value: string; label: string }[];
  label?: string;
}) {
  const id = useId();
  const labelId = useId();
  const heading = props.label ?? (props.extra?.length ? "Scope" : "Project scope");
  return (
    <section aria-labelledby={labelId} data-project-scope className="flex flex-col gap-1">
      <SectionHeader id={labelId} line="tight" className="px-settings-inset">
        {heading}
      </SectionHeader>
      <ListFrame className="bg-raised">
        <SettingsRow
          leading={<Glyph icon={Folder} size={16} className="text-fg-2" />}
          title="Settings for"
          htmlFor={id}
          description={props.description || "Applies to the selected project."}
          control={
            <div className={SELECT_W}>
              <Select
                size="sm"
                id={id}
                label="Settings for"
                value={props.value}
                options={[
                  ...(props.extra ?? []),
                  ...props.projects.map((p) => ({ value: p.id, label: p.name, ...(props.extra?.length ? { group: "Projects" } : {}) })),
                ]}
                onChange={props.onChange}
              />
            </div>
          }
        />
      </ListFrame>
    </section>
  );
}

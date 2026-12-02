import type { Project } from "@octo/agent-client";
import { Folder } from "lucide-react";
import { createContext, useCallback, useContext, useId, useMemo, useState, type ReactNode } from "react";
import { ListFrame } from "../primitives/Card";
import { Glyph } from "../primitives/Glyph";
import { SectionHeader } from "../primitives/SectionHeader";
import { Select } from "../primitives/Select";
import { SELECT_W, SettingsRow } from "./parts";

type ScopeContextValue = {
  pick: string | null;
  choose(id: string): void;
};

const ScopeContext = createContext<ScopeContextValue | null>(null);

/** Keeps the chosen per-project scope across sections while Settings is open; resets on close or when `openProject` changes. */
export function ProjectScopeProvider({ openProject, children }: { openProject: string | null; children: ReactNode }) {
  const [state, setState] = useState<{ open: string | null; pick: string | null }>({ open: openProject, pick: null });
  const pick = state.open === openProject ? state.pick : null;
  const choose = useCallback((id: string) => setState({ open: openProject, pick: id }), [openProject]);
  const value = useMemo<ScopeContextValue>(() => ({ pick, choose }), [pick, choose]);
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

/** Projects in a stable order (by name): a list must not reorder while a person edits one of them (B11). */
export const byName = (a: Pick<Project, "name">, b: Pick<Project, "name">) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/**
 * B10: the one way per-project settings are chosen — a scope menu above the per-project groups (Models, Commands,
 * Memory, Budget). It starts on the project chosen last in Settings, else the one open in the app, else the first by name.
 */
export function useProjectScope(projects: readonly Project[], openProject: string | null) {
  const ctx = useContext(ScopeContext);
  const [local, setLocal] = useState<{ open: string | null; pick: string | null }>({ open: openProject, pick: null });
  const pick = ctx ? ctx.pick : local.open === openProject ? local.pick : null;
  const sorted = useMemo(() => [...projects].sort(byName), [projects]);
  const project = sorted.find((p) => p.id === pick) ?? sorted.find((p) => p.id === openProject) ?? sorted[0];
  const choose = useCallback(
    (id: string) => {
      if (ctx) ctx.choose(id);
      else setLocal({ open: openProject, pick: id });
    },
    [ctx, openProject],
  );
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

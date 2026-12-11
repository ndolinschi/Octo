import type { ProviderList } from "@octo/agent-client";
import { useId, useMemo, useState } from "react";
import { modelsPatchForSessionChoice } from "../../lib/models";
import { useHiddenModels, useProviders } from "../../lib/providers";
import { useApp } from "../../state/app";
import { Select } from "../primitives/Select";
import { SkeletonList } from "../primitives/Skeleton";
import { useHarnessSettings } from "./harnessSettings";
import { UNAVAILABLE_REASON, withAvailability } from "./modelAvailability";
import { modelOptions, MODEL_ROWS, TIERS_NOTE, type ModelRow } from "./modelRows";
import { LoadErrorRow, SELECT_W, SaveStatus, SettingsGroup, SettingsRow, UnavailableStatus } from "./parts";
import { ModelsProblem } from "./ModelsProblem";
import { ProjectModels } from "./ProjectModels";
import { ScopePicker, useProjectScope } from "./scope";
import { useProjectDetails } from "./useProjectDetails";
import { useSave } from "./useSave";
import { VisibleModels } from "./VisibleModels";

type Scope = "defaults" | "project";
const DEFAULTS = "__defaults__";

/**
 * Decisions 59 and 74: Models has two scopes, chosen in the section's scope menu (B10). "Defaults for new projects" is this
 * computer (the models new projects start with, and which models pickers show); a project is its own four models, inherited
 * from the defaults until changed. The menu is only offered while a project exists.
 */
export function ModelsSection(props: { projectId?: string | null }) {
  const { bridge } = useApp();
  const providers = useProviders(bridge);
  const harness = useHarnessSettings();
  const { details, update } = useProjectDetails();
  const [scope, setScope] = useState<Scope>("defaults");
  const list = providers.status === "ready" ? providers.list : null;
  // B10: the same scope menu as every per-project section; here it also offers the defaults for new projects.
  const { sorted, project, choose } = useProjectScope(details.status === "ready" ? details.projects : [], props.projectId ?? null);
  const projectScope = scope === "project" && project !== undefined;
  const loading = providers.status === "loading" || harness.load.status === "loading";
  return (
    <>
      {project && (
        // U1 (polish 2026-12): the scope menu sits in the page's title row.
        <ScopePicker
          projects={sorted}
          value={projectScope ? project.id : DEFAULTS}
          extra={[{ value: DEFAULTS, label: "Defaults for new projects" }]}
          onChange={(v) => {
            if (v === DEFAULTS) return setScope("defaults");
            choose(v);
            setScope("project");
          }}
        />
      )}
      {projectScope && list && <ProjectModels key={project.id} project={project} list={list} update={update} />}
      {projectScope && providers.status === "loading" && <SkeletonList count={4} size="lg" twoLine />}
      {projectScope && providers.status === "error" && (
        <SettingsGroup label="Models" scope="This project" footer={TIERS_NOTE}>
          <LoadErrorRow
            what="providers"
            message={providers.message.replace(/\.$/, "")}
            hint="Retry once Octo's local service is running."
            onRetry={() => void providers.refresh()}
          />
        </SettingsGroup>
      )}
      {!projectScope && (
        <>
          <SettingsGroup
            label="Default models"
            scope="New projects"
            // U3 (polish 2026-12): the models that can't run are said under the rows they concern, not between groups.
            notice={
              list &&
              harness.load.status === "ready" && (
                <ModelsProblem
                  list={list}
                  values={MODEL_ROWS.map((d) => (typeof harness.get(d.id)?.value === "string" ? String(harness.get(d.id)?.value) : ""))}
                  onApply={(next) => harness.save({ set: Object.fromEntries(MODEL_ROWS.flatMap((d, i) => (next[i] !== undefined ? [[d.id, next[i]]] : []))) })}
                />
              )
            }
            footer={TIERS_NOTE}
          >
            {loading && <SkeletonList count={MODEL_ROWS.length} size="lg" twoLine />}
            {harness.load.status === "unavailable" && <SettingsRow title="Not available here" description="This window can't change the default models." />}
            {harness.load.status === "error" && (
              <LoadErrorRow what="settings" message={harness.load.message} hint="Retry once Octo's local service is running." onRetry={harness.reload} />
            )}
            {providers.status === "error" && (
              <LoadErrorRow
                what="providers"
                message={providers.message.replace(/\.$/, "")}
                hint="Retry once Octo's local service is running."
                onRetry={() => void providers.refresh()}
              />
            )}
            {list && harness.load.status === "ready" && MODEL_ROWS.map((d) => <DefaultModelRow key={d.id} def={d} list={list} />)}
          </SettingsGroup>
          {list && <VisibleModels list={list} />}
        </>
      )}
    </>
  );
}

function DefaultModelRow({ def, list }: { def: ModelRow; list: ProviderList }) {
  const harness = useHarnessSettings();
  const [saved, run] = useSave();
  const [hidden] = useHiddenModels();
  const id = useId();
  const s = harness.get(def.id);
  const value = typeof s?.value === "string" ? s.value : "";
  const { options, unavailable } = useMemo(() => withAvailability(list, modelOptions(list, new Set(hidden), value), value), [list, hidden, value]);
  if (!s) return null;
  const choose = (v: string) => {
    const patch: Record<string, string> = { [def.id]: v };
    if (def.field === "orchestrator") {
      const current: Partial<Record<"fast" | "balanced" | "deep", string>> = {};
      for (const row of MODEL_ROWS) {
        if (row.field === "orchestrator") continue;
        const val = harness.get(row.id)?.value;
        if (typeof val === "string") current[row.field] = val;
      }
      const aligned = modelsPatchForSessionChoice(v, current);
      for (const row of MODEL_ROWS) {
        if (row.field === "orchestrator") continue;
        const nextVal = aligned[row.field];
        if (nextVal && harness.get(row.id)?.editable !== false) patch[row.id] = nextVal;
      }
    }
    void run(() => harness.save({ set: patch }));
  };
  return (
    <SettingsRow
      rowId={def.rowId}
      title={def.title}
      htmlFor={id}
      description={s.editable ? def.description : (s.note ?? `Set by the ${s.source}.`)}
      status={unavailable ? <UnavailableStatus reason={UNAVAILABLE_REASON} saved={<SaveStatus state={saved} />} /> : <SaveStatus state={saved} />}
      control={
        // The width sits on a wrapper: the select's own `w-full` would win over a `w-64` on it and size it by its text.
        <div className={SELECT_W}>
          <Select
            size="sm"
            id={id}
            label={def.title}
            value={value}
            options={options}
            disabled={!s.editable || list.providers.every((p) => p.state !== "ready")}
            onChange={choose}
          />
        </div>
      }
    />
  );
}

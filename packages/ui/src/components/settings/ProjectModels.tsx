import type { Project, ProjectInput, ProviderList } from "@octo/agent-client";
import { useId, useMemo } from "react";
import { modelsPatchForSessionChoice } from "../../lib/models";
import { canRun, chipLabel, useHiddenModels } from "../../lib/providers";
import { Button } from "../primitives/Button";
import { Select } from "../primitives/Select";
import { Switch } from "../primitives/Switch";
import { useHarnessSettings } from "./harnessSettings";
import { LimitFallbackGroup } from "./LimitFallbackGroup";
import { UNAVAILABLE_REASON, withAvailability } from "./modelAvailability";
import { ModelsProblem } from "./ModelsProblem";
import { modelOptions, MODEL_ROWS, TIERS_NOTE, type ModelRow } from "./modelRows";
import { SaveStatus, SELECT_W, SettingsGroup, SettingsRow, UnavailableStatus } from "./parts";
import { useSave } from "./useSave";

/**
 * Decision 74, the project scope of Models: the project's own models, each saying "Inherited from defaults" while it equals the
 * default (the harness copies the defaults into a project when it is created, so "inherited" means equal today) and offering
 * "Reset to default" once it differs.
 */
export function ProjectModels(props: { project: Project; list: ProviderList; update(id: string, patch: Partial<ProjectInput>): Promise<void> }) {
  const harness = useHarnessSettings();
  const problemShown = MODEL_ROWS.some((row) => {
    const value = props.project.models[row.field];
    return value !== "" && !canRun(props.list, value);
  });
  return (
    <>
      <ModelsProblem
        list={props.list}
        values={MODEL_ROWS.map((row) => props.project.models[row.field])}
        onApply={(next) =>
          props.update(props.project.id, {
            models: Object.fromEntries(MODEL_ROWS.flatMap((row, i) => (next[i] !== undefined ? [[row.field, next[i]]] : []))),
          })
        }
      />
      <SettingsGroup
        label="Models"
        scope="This project"
        id="row-project-models"
        footer={`${TIERS_NOTE} Changing a default later does not change existing projects.`}
      >
        {MODEL_ROWS.map((row) => {
          const d = harness.get(row.id)?.value;
          return <ProjectModelRow key={row.id} row={row} {...props} defaultValue={typeof d === "string" && d !== "" ? d : null} />;
        })}
        <ProjectJudgeRow {...props} problemShown={problemShown} />
        <ProjectCodeModeRow project={props.project} update={props.update} />
      </SettingsGroup>
      <LimitFallbackGroup project={props.project} list={props.list} update={(patch) => props.update(props.project.id, patch)} />
    </>
  );
}

function ProjectCodeModeRow(props: { project: Project; update(id: string, patch: Partial<ProjectInput>): Promise<void> }) {
  const [saved, run] = useSave();
  const id = useId();
  const enabled = props.project.code_mode === true;
  return (
    <SettingsRow
      rowId="project-code-mode"
      title="Code Mode"
      htmlFor={id}
      description="Replace individual tool schemas with a single sandboxed run_code TypeScript tool for this project."
      status={<SaveStatus state={saved} />}
      inlineControl
      control={
        <Switch
          id={id}
          label={`Code Mode for ${props.project.name}`}
          checked={enabled}
          onChange={(next) => void run(() => props.update(props.project.id, { code_mode: next }))}
        />
      }
    />
  );
}

const JUDGE_TIER_OPTIONS = [
  { value: "fast", label: "Fast tier", group: "Tiers" },
  { value: "balanced", label: "Balanced tier", group: "Tiers" },
  { value: "deep", label: "Deep tier", group: "Tiers" },
] as const;

const JUDGE_TIERS: ReadonlySet<string> = new Set(JUDGE_TIER_OPTIONS.map((o) => o.value));

function ProjectJudgeRow(props: {
  project: Project;
  list: ProviderList;
  /** The notice above the group is up: the judge's own amber status would say the same cause twice. */
  problemShown: boolean;
  update(id: string, patch: Partial<ProjectInput>): Promise<void>;
}) {
  const { project, list } = props;
  const [saved, run] = useSave();
  const [hidden] = useHiddenModels();
  const id = useId();
  const raw = project.models.judge?.trim() ?? "";
  const value = raw || "auto";
  const isTier = JUDGE_TIERS.has(raw);
  const { problemShown } = props;
  const { options, unavailable } = useMemo(() => {
    const all = modelOptions(list, new Set(hidden), isTier ? "" : raw);
    const models = problemShown ? { options: all, unavailable: false } : withAvailability(list, all, isTier ? "" : raw);
    return { options: [{ value: "auto", label: "Automatic (default)" }, ...JUDGE_TIER_OPTIONS, ...models.options], unavailable: models.unavailable };
  }, [list, hidden, raw, isTier, problemShown]);
  const set = (model: string) => void run(() => props.update(project.id, { models: { judge: model } }));
  const chosenLabel = isTier ? (JUDGE_TIER_OPTIONS.find((o) => o.value === raw)?.label ?? raw) : chipLabel(raw, list);
  return (
    <SettingsRow
      rowId="project-autopilot-judge"
      title="Autopilot judge"
      htmlFor={id}
      description={raw ? `Judge for Autopilot turns (${chosenLabel}).` : "Answers questions and continues turns in Autopilot mode."}
      status={unavailable ? <UnavailableStatus reason={UNAVAILABLE_REASON} saved={<SaveStatus state={saved} />} /> : <SaveStatus state={saved} />}
      control={
        <>
          {raw && (
            <Button variant="quiet" size="sm" onClick={() => set("auto")}>
              Reset to default
            </Button>
          )}
          <div className={SELECT_W}>
            <Select size="sm" id={id} label={`Autopilot judge of ${project.name}`} value={value} options={options} onChange={set} />
          </div>
        </>
      }
    />
  );
}

function ProjectModelRow(props: {
  row: ModelRow;
  project: Project;
  list: ProviderList;
  defaultValue: string | null;
  update(id: string, patch: Partial<ProjectInput>): Promise<void>;
}) {
  const { row, project, list, defaultValue } = props;
  const [saved, run] = useSave();
  const [hidden] = useHiddenModels();
  const id = useId();
  const value = project.models[row.field];
  const options = useMemo(() => modelOptions(list, new Set(hidden), value), [list, hidden, value]);
  const inherited = defaultValue !== null && value === defaultValue;
  const set = (model: string) =>
    void run(() =>
      props.update(project.id, {
        models: row.field === "orchestrator" ? modelsPatchForSessionChoice(model, project.models) : { [row.field]: model },
      }),
    );
  return (
    <SettingsRow
      rowId={`project-${row.rowId}`}
      title={row.title}
      htmlFor={id}
      description={
        defaultValue === null ? row.projectDescription : inherited ? "Same as the default" : `Set for this project. Default: ${chipLabel(defaultValue, list)}.`
      }
      status={<SaveStatus state={saved} />}
      control={
        <>
          {!inherited && defaultValue !== null && (
            <Button variant="quiet" size="sm" onClick={() => set(defaultValue)}>
              Reset to default
            </Button>
          )}
          <div className={SELECT_W}>
            <Select size="sm" id={id} label={`${row.title} of ${project.name}`} value={value} options={options} onChange={set} />
          </div>
        </>
      }
    />
  );
}

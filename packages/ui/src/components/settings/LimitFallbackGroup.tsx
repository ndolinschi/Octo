import type { Project, ProjectInput, ProviderList } from "@octo/agent-client";
import { Plus } from "lucide-react";
import { lazy, Suspense, useId, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import {
  appendFallback,
  describeFallbackEntry,
  fallbackExclusionSet,
  MAX_LIMIT_FALLBACK,
  moveFallback,
  removeFallbackAt,
  type FallbackEntryStatus,
} from "../../lib/providers";
import { mayChangeProject, ON_YOUR_COMPUTER } from "../../lib/remoteDevice";
import { useHost } from "../../state/host";
import { Button } from "../primitives/Button";
import type { MenuItem } from "../primitives/Menu";
import { MenuButton } from "../primitives/MenuButton";
import { Presence } from "../primitives/Presence";
import { Switch } from "../primitives/Switch";
import { SaveStatus, SettingsGroup, SettingsRow } from "./parts";
import { useSave } from "./useSave";

const ModelPickerPanel = lazy(() => import("../shared/ModelPickerPanel").then((m) => ({ default: m.ModelPickerPanel })));

function statusClass(status: FallbackEntryStatus): string {
  switch (status) {
    case "ready":
      return "text-ok";
    case "metered":
    case "limited":
    case "logged_out":
      return "text-warn";
    case "unavailable":
      return "text-fg-3";
  }
}

/**
 * Opt-in ordered backup models/agents (`models.limit_fallback`) tried during the same turn when the project's
 * main model hits a plan usage limit. Disabled by default when empty; remote paired devices are read-only.
 */
export function LimitFallbackGroup(props: {
  project: Project;
  list: ProviderList | null;
  update(patch: Partial<ProjectInput>): Promise<void>;
  disabled?: boolean | undefined;
}) {
  const device = useHost().remoteDevice;
  const readOnly = props.disabled === true || !mayChangeProject(device);
  const [saved, run] = useSave();
  const [picking, setPicking] = useState(false);
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const switchId = useId();

  const fallbacks = props.project.models.limit_fallback ?? [];
  const enabled = fallbacks.length > 0 || expandedFor === props.project.id;
  const exclude = fallbackExclusionSet(props.project.models.orchestrator, fallbacks);
  const busy = saved.kind === "saving";

  const saveList = async (next: string[]) => {
    await run(() => props.update({ models: { limit_fallback: next } }));
  };

  const toggle = (next: boolean) => {
    if (next) {
      setExpandedFor(props.project.id);
      return;
    }
    setExpandedFor(null);
    setPicking(false);
    if (fallbacks.length > 0) void saveList([]);
  };

  return (
    <>
      <SettingsGroup
        id="row-project-limit-fallback"
        label="When a limit is reached"
        scope="This project"
        footer="The request and a short recap of this chat are sent to the next agent in the list. Entries marked metered can cost money."
      >
        <SettingsRow
          htmlFor={switchId}
          title="Continue on another agent automatically"
          description={
            readOnly ? `${ON_YOUR_COMPUTER}.` : "Off by default. Tried in order for plan usage limits on the main model; your project model stays unchanged."
          }
          status={<SaveStatus state={saved} />}
          control={<Switch id={switchId} label="Continue on another agent automatically" checked={enabled} disabled={readOnly || busy} onChange={toggle} />}
        />
        {enabled && (
          <>
            {fallbacks.map((ref, i) => {
              const info = describeFallbackEntry(ref, props.list, props.project.models);
              const badgeText = info.metered && !info.statusText.toLowerCase().includes("metered") ? `Metered · ${info.statusText}` : info.statusText;
              const badge = <span className={cn("text-xs whitespace-nowrap", statusClass(info.status))}>{badgeText}</span>;
              const actions: MenuItem[] = [
                {
                  id: "up",
                  label: "Move up",
                  disabled: busy || i === 0,
                  run: () => void saveList(moveFallback(fallbacks, i, -1)),
                },
                {
                  id: "down",
                  label: "Move down",
                  disabled: busy || i === fallbacks.length - 1,
                  run: () => void saveList(moveFallback(fallbacks, i, 1)),
                },
                {
                  id: "remove",
                  label: "Remove",
                  disabled: busy,
                  run: () => void saveList(removeFallbackAt(fallbacks, i)),
                },
              ];
              return (
                <SettingsRow
                  key={ref}
                  actionRow
                  statusOnTitle
                  title={`${i + 1}. ${info.label}`}
                  status={badge}
                  control={
                    readOnly ? null : (
                      <>
                        <div className="hidden shrink-0 items-center gap-1 sm:flex">
                          <Button variant="quiet" size="xs" disabled={busy || i === 0} onClick={() => void saveList(moveFallback(fallbacks, i, -1))}>
                            Move up
                          </Button>
                          <Button
                            variant="quiet"
                            size="xs"
                            disabled={busy || i === fallbacks.length - 1}
                            onClick={() => void saveList(moveFallback(fallbacks, i, 1))}
                          >
                            Move down
                          </Button>
                          <Button variant="quiet" size="xs" disabled={busy} onClick={() => void saveList(removeFallbackAt(fallbacks, i))}>
                            Remove
                          </Button>
                        </div>
                        <div className="sm:hidden">
                          <MenuButton label={`Actions for ${info.label}`} text="Actions" size="xs" alignEnd items={actions} />
                        </div>
                      </>
                    )
                  }
                />
              );
            })}
            {!readOnly && (
              <SettingsRow
                actionRow
                statusOnTitle
                title={
                  fallbacks.length >= MAX_LIMIT_FALLBACK
                    ? "Maximum 4 backups reached"
                    : fallbacks.length === 0
                      ? "No backup models selected"
                      : "Add another backup"
                }
                description={fallbacks.length >= MAX_LIMIT_FALLBACK ? "Remove or reorder an entry above." : "Tried in order (up to 3 switches per request)."}
                control={
                  <div className="flex shrink-0 items-center gap-2">
                    {fallbacks.length < MAX_LIMIT_FALLBACK && (
                      <Button
                        ref={addButton}
                        size="sm"
                        variant="secondary"
                        icon={Plus}
                        aria-haspopup="dialog"
                        aria-expanded={picking}
                        disabled={busy}
                        onClick={() => setPicking((o) => !o)}
                      >
                        Add
                      </Button>
                    )}
                    {fallbacks.length > 0 && (
                      <Button variant="quiet" size="sm" disabled={busy} onClick={() => void saveList([])}>
                        Clear
                      </Button>
                    )}
                  </div>
                }
              />
            )}
          </>
        )}
      </SettingsGroup>
      <Presence show={picking}>
        {picking && (
          <Suspense fallback={null}>
            <ModelPickerPanel
              label="Add fallback"
              value=""
              custom
              exclude={exclude}
              onChoose={(value) => void saveList(appendFallback(fallbacks, value, props.project.models.orchestrator))}
              onChooseUnverified={(value) => void saveList(appendFallback(fallbacks, value, props.project.models.orchestrator))}
              anchor={addButton}
              side="bottom"
              onClose={() => setPicking(false)}
            />
          </Suspense>
        )}
      </Presence>
    </>
  );
}

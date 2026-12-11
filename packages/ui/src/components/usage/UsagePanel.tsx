import { useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { usePageVisible } from "../../lib/hooksMore";
import { PANEL_COLUMN } from "../../lib/panelColumn";
import { useQuietOpen } from "../../lib/quietFocus";
import { USAGE_PERIODS } from "../../lib/usage/model";
import { DEFAULT_USAGE_VIEW, type UsageSegment, type UsageView } from "../../lib/usageView";
import { toolTab } from "../../state/workspace/layout";
import { USAGE_VIEW } from "../../state/workspace/tabMemory";
import { useWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { Panel, PanelBody, PanelEmpty } from "../primitives/Panel";
import { Select } from "../primitives/Select";
import { ViewTabs } from "../primitives/ViewTabs";
import { PanelPurpose } from "../shared/PanelPurpose";
import { UsageLimits } from "./UsageLimits";
import { UsageByAgent, UsageByDay, UsageByModel, UsageSummaryStrip, usageEmpty } from "./UsageViews";
import { useUsageReports } from "./useUsage";

const TAB = toolTab("usage");
const PERIOD_OPTIONS = USAGE_PERIODS.map((p) => ({ value: p.id, label: p.label }));
const SCOPE_OPTIONS = [
  { value: "project", label: "This project" },
  { value: "all", label: "All projects" },
];

/**
 * The Usage tab (decision 86): compact 2-row chrome (`Panel` bar with Period/Scope actions + `ViewTabs` with By model ·
 * By agent · By day · Limits and trailing Show tiers toggle), KPI summary strip with project budget status, and the
 * active breakdown table or API rate limits. Controls are remembered per tab.
 */
export function UsagePanel() {
  const ws = useWorkspace();
  const [view, setViewState] = useState<UsageView>(() => ws.memory.get(TAB, USAGE_VIEW) ?? DEFAULT_USAGE_VIEW);
  const setView = (patch: Partial<UsageView>) =>
    setViewState((v) => {
      const next = { ...v, ...patch };
      ws.memory.set(TAB, USAGE_VIEW, next);
      return next;
    });
  const pageVisible = usePageVisible();
  const shown = ws.isVisible(TAB) && pageVisible;
  const showFilters = view.segment !== "limits";
  const { load: reports, retry } = useUsageReports(view, shown && showFilters);
  const allProjects = view.scope === "all";
  const items: { id: UsageSegment; label: string }[] = [
    { id: "model", label: "By model" },
    { id: "agent", label: allProjects ? "By project" : "By agent" },
    { id: "day", label: "By day" },
    { id: "limits", label: "Limits" },
  ];
  // B4.3: focus the dock moves here on opening draws no ring until the first key or press.
  const quiet = useRef<HTMLDivElement>(null);
  useQuietOpen(quiet);
  return (
    <div ref={quiet} data-usage className="@container h-full min-h-0">
      <Panel
        name="usage"
        title="Usage"
        lead={<PanelPurpose tool="usage" />}
        actions={
          showFilters ? (
            <div className="flex items-center gap-1.5">
              <div className="w-40 @max-sm:w-36">
                <Select
                  size="sm"
                  label="Period"
                  prefix="Period:"
                  value={view.period}
                  onChange={(period) => setView({ period: USAGE_PERIODS.find((p) => p.id === period)?.id ?? view.period })}
                  options={PERIOD_OPTIONS}
                />
              </div>
              <div className="w-40 @max-sm:w-36">
                <Select
                  size="sm"
                  label="Scope"
                  prefix="Scope:"
                  value={view.scope}
                  onChange={(scope) => setView({ scope: scope === "all" ? "all" : "project" })}
                  options={SCOPE_OPTIONS}
                />
              </div>
            </div>
          ) : undefined
        }
        views={
          <ViewTabs
            label="Usage"
            options={items}
            value={view.segment}
            onChange={(segment) => setView({ segment })}
            trailing={
              view.segment === "model" && !allProjects ? (
                <Button variant="quiet" size="xs" pressed={view.roles} onClick={() => setView({ roles: !view.roles })}>
                  Show tiers
                </Button>
              ) : undefined
            }
          />
        }
      >
        {usageEmpty(reports, view.segment) ? (
          <PanelEmpty title="No usage in this range">Tokens appear here after a request or an agent gets a model response.</PanelEmpty>
        ) : (
          <PanelBody fade>
            <div className={cn("@container/usage mx-auto flex flex-col gap-3 pt-2", PANEL_COLUMN)}>
              {showFilters && <UsageSummaryStrip load={reports} view={view} />}
              {view.segment === "model" && <UsageByModel load={reports} view={view} onRetry={retry} />}
              {view.segment === "agent" && <UsageByAgent load={reports} view={view} onRetry={retry} />}
              {view.segment === "day" && <UsageByDay load={reports} view={view} shown={shown} onRetry={retry} />}
              {view.segment === "limits" && <UsageLimits />}
            </div>
          </PanelBody>
        )}
      </Panel>
    </div>
  );
}

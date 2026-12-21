import { SETTING_IDS, type Provider } from "@octo/agent-client";
import { ChevronRight } from "lucide-react";
import { Fragment, memo, useCallback, useId, useMemo, useState } from "react";
import {
  EXPERIMENTAL_TIP,
  OPENCODE_API_PROVIDER,
  providerDisplayLabel,
  providerSettingsGroups,
  providerStateText,
  providerSummaryLine,
  stateTone,
  useProviders,
} from "../../lib/providers";
import { useAppBridge } from "../../state/app";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { LeadingTile } from "../primitives/LeadingTile";
import { ProviderMark } from "../primitives/ProviderMark";
import { SkeletonList } from "../primitives/Skeleton";
import { useHarnessSettings } from "./harnessSettings";
import { ProviderDetail } from "./ProviderDetail";
import { ProviderStatusPill, RowToggle, TOGGLE_ROW } from "./ProviderParts";
import { RouterSettings } from "./RouterSettings";
import { SettingsGroup, SettingsRow } from "./parts";

const EMPTY_PROVIDERS: readonly Provider[] = [];

/**
 * Settings → Providers following the same single-column SettingsGroup + SettingsRow pattern as Settings → Models and Router:
 * full-width grouped surfaces (`Connected`, `Needs attention`, `Not set up`, `Router`), each provider row expandable inline.
 */
export function ProvidersSection() {
  const bridge = useAppBridge();
  const providers = useProviders(bridge);
  const harness = useHarnessSettings();
  const list = providers.status === "loading" ? null : providers.list;
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState(false);
  const [routerOpen, setRouterOpen] = useState(false);

  const openRouter = useCallback(() => {
    setRouterOpen(true);
    window.setTimeout(() => document.getElementById("row-router-group")?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
  }, []);

  const toggleOpen = useCallback((id: string) => {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const focusProvider = useCallback((id: string) => {
    setExpanded(true);
    setOpenIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    window.setTimeout(() => document.getElementById(`row-provider-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
  }, []);

  const all = list?.providers ?? EMPTY_PROVIDERS;
  const groups = useMemo(() => providerSettingsGroups(all, { expanded }), [all, expanded]);
  const apiRestartNeeded = harness.needsRestart(SETTING_IDS.anthropicApiKey);
  const opencodeRestartNeeded =
    harness.needsRestart(SETTING_IDS.opencodeApiKey) || harness.needsRestart(SETTING_IDS.opencodeBaseUrl) || harness.needsRestart(SETTING_IDS.opencodeSdk);

  return (
    <>
      {providers.status === "loading" && (
        <SettingsGroup label="Providers" id="row-providers">
          <SkeletonList count={4} size="lg" twoLine />
        </SettingsGroup>
      )}
      {providers.status === "error" && (
        <SettingsGroup label="Providers" id="row-providers">
          <Notice
            form="block"
            tone="error"
            title="Couldn't load providers"
            actions={
              <Button size="sm" onClick={() => void providers.refresh()}>
                Retry
              </Button>
            }
          >
            {providers.message.replace(/\.$/, "")}. Check that Octo&apos;s local service is running, then retry.
          </Notice>
        </SettingsGroup>
      )}
      {list &&
        groups.map((g, gi) => (
          <SettingsGroup
            key={g.id}
            id={gi === 0 ? "row-providers" : undefined}
            label={g.label}
            aside={
              g.foldable ? (
                <Button variant="quiet" size="xs" onClick={() => setExpanded(false)} className="-mr-2">
                  Show fewer
                </Button>
              ) : (
                <span className="text-xs text-fg-3 tabular-nums">{g.count}</span>
              )
            }
          >
            {g.foldedLabel ? (
              <SettingsRow
                title={g.foldedLabel}
                description={g.foldedNames}
                className={TOGGLE_ROW}
                actionRow
                control={
                  <Button
                    variant="quiet"
                    size="sm"
                    icon={ChevronRight}
                    aria-expanded={false}
                    onClick={() => setExpanded(true)}
                    className="max-settings:-ml-2 settings:-mr-2"
                  >
                    Show
                  </Button>
                }
              />
            ) : (
              g.providers.map((provider) => (
                <ProviderSettingsItem
                  key={provider.id}
                  provider={provider}
                  open={openIds.has(provider.id)}
                  restartNeeded={provider.id === OPENCODE_API_PROVIDER ? opencodeRestartNeeded : provider.kind === "api" && apiRestartNeeded}
                  onToggle={toggleOpen}
                  onRouter={openRouter}
                  onSelect={focusProvider}
                />
              ))
            )}
          </SettingsGroup>
        ))}
      <RouterSettings open={routerOpen} onOpen={setRouterOpen} />
    </>
  );
}

const ProviderSettingsItem = memo(function ProviderSettingsItem({
  provider: p,
  open,
  restartNeeded,
  onToggle,
  onRouter,
  onSelect,
}: {
  provider: Provider;
  open: boolean;
  restartNeeded: boolean;
  onToggle(id: string): void;
  onRouter(): void;
  onSelect(id: string): void;
}) {
  const panelId = useId();
  const label = providerDisplayLabel(p);
  const tone = restartNeeded ? "warn" : stateTone(p);
  const statusLabel = restartNeeded ? "Restart needed" : providerStateText(p);

  return (
    <Fragment>
      <SettingsRow
        rowId={`provider-${p.id}`}
        actionRow
        statusOnTitle
        leading={
          <LeadingTile>
            <ProviderMark id={p.id} label={label} size={20} />
          </LeadingTile>
        }
        title={
          p.experimental ? (
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate">{label}</span>
              <span title={EXPERIMENTAL_TIP} className="relative z-10 shrink-0 rounded-xs bg-raised px-1.5 py-0.5 text-xs leading-4 text-fg-3">
                Experimental
              </span>
            </span>
          ) : (
            label
          )
        }
        description={providerSummaryLine(p)}
        status={<ProviderStatusPill tone={tone} label={statusLabel} />}
        statusOrder="before"
        className={TOGGLE_ROW}
        control={<RowToggle open={open} label={label} controls={panelId} onToggle={() => onToggle(p.id)} />}
      />
      {open && (
        <div id={panelId} className="min-w-0">
          <ProviderDetail key={p.id} provider={p} onRouter={onRouter} onSelect={onSelect} />
        </div>
      )}
    </Fragment>
  );
});

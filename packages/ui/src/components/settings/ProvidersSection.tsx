import { SETTING_IDS, type Provider } from "@octo/agent-client";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Fragment, useId, useMemo, useState } from "react";
import { EXPERIMENTAL_TIP, providerDisplayLabel, providerGroups, providerStateText, providerSummaryLine, stateTone, useProviders } from "../../lib/providers";
import { useApp } from "../../state/app";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { ProviderMark } from "../primitives/ProviderMark";
import { SkeletonList } from "../primitives/Skeleton";
import { useHarnessSettings } from "./harnessSettings";
import { ProviderDetail } from "./ProviderDetail";
import { ProviderStatusPill } from "./ProviderParts";
import { RouterSettings } from "./RouterSettings";
import { SettingsGroup, SettingsRow } from "./parts";

/**
 * Settings → Providers following the same single-column SettingsGroup + SettingsRow pattern as Settings → Models and Router:
 * full-width grouped surfaces (`Connected`, `Needs attention`, `Not set up`, `Router`), each provider row expandable inline.
 */
export function ProvidersSection() {
  const { bridge } = useApp();
  const providers = useProviders(bridge);
  const list = providers.status === "loading" ? null : providers.list;
  const [openIds, setOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState(false);
  const [routerOpen, setRouterOpen] = useState(false);

  const openRouter = () => {
    setRouterOpen(true);
    window.setTimeout(() => document.getElementById("row-router-group")?.scrollIntoView({ block: "start", behavior: "smooth" }), 50);
  };

  const toggleOpen = (id: string) => {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const focusProvider = (id: string) => {
    setExpanded(true);
    setOpenIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    window.setTimeout(() => document.getElementById(`row-provider-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
  };

  const all = useMemo(() => list?.providers ?? [], [list]);
  const byId = useMemo(() => new Map(all.map((p) => [p.id, p])), [all]);
  const groups = useMemo(() => providerGroups(all, { expanded }), [all, expanded]);
  const notSetUpNames = useMemo(
    () =>
      all
        .filter((p) => p.state === "not_installed" || p.state === "not_connected" || p.state === "not_supported")
        .map((p) => providerDisplayLabel(p))
        .join(", "),
    [all],
  );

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
                description={notSetUpNames}
                control={
                  <Button variant="quiet" size="sm" icon={ChevronRight} aria-expanded={false} onClick={() => setExpanded(true)} className="-mr-2">
                    Show
                  </Button>
                }
              />
            ) : (
              g.rows.map((r) => {
                const provider = byId.get(r.id);
                if (!provider) return null;
                return (
                  <ProviderSettingsItem
                    key={provider.id}
                    provider={provider}
                    open={openIds.has(provider.id)}
                    onToggle={() => toggleOpen(provider.id)}
                    onRouter={openRouter}
                    onSelect={focusProvider}
                  />
                );
              })
            )}
          </SettingsGroup>
        ))}
      <RouterSettings open={routerOpen} onOpen={setRouterOpen} />
    </>
  );
}

function ProviderSettingsItem({
  provider: p,
  open,
  onToggle,
  onRouter,
  onSelect,
}: {
  provider: Provider;
  open: boolean;
  onToggle(): void;
  onRouter(): void;
  onSelect(id: string): void;
}) {
  const harness = useHarnessSettings();
  const panelId = useId();
  const label = providerDisplayLabel(p);
  const restartNeeded = p.kind === "api" && harness.needsRestart(SETTING_IDS.anthropicApiKey);
  const tone = restartNeeded ? "warn" : stateTone(p);
  const statusLabel = restartNeeded ? "Restart needed" : providerStateText(p);

  return (
    <Fragment>
      <SettingsRow
        rowId={`provider-${p.id}`}
        leading={<ProviderMark id={p.id} label={label} size={16} className="text-fg-2" />}
        title={
          p.experimental ? (
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate">{label}</span>
              <span title={EXPERIMENTAL_TIP} className="shrink-0 rounded-xs bg-raised px-1.5 py-0.5 text-xs leading-4 text-fg-3">
                Experimental
              </span>
            </span>
          ) : (
            label
          )
        }
        description={providerSummaryLine(p)}
        status={<ProviderStatusPill tone={tone} label={statusLabel} />}
        control={
          <Button
            variant="quiet"
            size="sm"
            icon={open ? ChevronDown : ChevronRight}
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={`${open ? "Hide" : "Show"} ${label}`}
            onClick={onToggle}
            className="-mr-2"
          >
            {open ? "Hide" : "Show"}
          </Button>
        }
      />
      {open && (
        <div id={panelId} className="min-w-0">
          <ProviderDetail key={p.id} provider={p} onRouter={onRouter} onSelect={onSelect} />
        </div>
      )}
    </Fragment>
  );
}

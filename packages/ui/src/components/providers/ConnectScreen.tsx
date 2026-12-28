import { ArrowLeft } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "../../lib/cn";
import { connectSubtitle, defaultProviderId, providerGroups, useProviders } from "../../lib/providers";
import { STREAK_BAND } from "../../lib/streakPresets";
import { useApp } from "../../state/app";
import { BrandMark } from "../primitives/BrandMark";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { SkeletonList } from "../primitives/Skeleton";
import { StreakLayer } from "../primitives/StreakLayer";
import { ConnectDetail } from "../shared/providers/ConnectDetail";
import { ProviderRows } from "../shared/providers/ProviderRows";

/**
 * Decisions 53 b and 91b: with no provider connected, Home and "New project" show this instead of a project form. It is
 * the Providers list of Settings (same rows and groups): a row selects, the detail beside it (below it under the container
 * floor) carries the steps and the one action. The streak is a band at the top with nothing on it (decision 91a).
 */
export function ConnectScreen() {
  const { bridge, theme, backdrop } = useApp();
  const providers = useProviders(bridge);
  const list = providers.status === "loading" ? null : providers.list;
  const [picked, setPicked] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const all = useMemo(() => list?.providers ?? [], [list]);
  const fallbackId = useMemo(() => {
    const ready = all.filter((p) => p.state === "ready");
    const nonOllama = all.filter((p) => p.kind !== "ollama");
    const pool = ready.length > 0 && ready.every((p) => p.kind === "ollama") && nonOllama.length > 0 ? nonOllama : all;
    return defaultProviderId(pool);
  }, [all]);
  const selected = all.find((p) => p.id === picked) ?? all.find((p) => p.id === fallbackId);
  const groups = providerGroups(all, { expanded, selectedId: selected?.id });
  return (
    <section aria-labelledby="connect-title" data-connect className="relative flex h-full flex-col overflow-hidden">
      {backdrop !== "off" && <StreakLayer preset={STREAK_BAND} theme={theme} mono={backdrop === "mono"} />}
      <div aria-hidden className={cn("shrink-0", backdrop === "off" ? "h-6" : "h-(--octo-band-h)")} />
      <div data-start-scroll className="relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-none">
        <div className="@container mx-auto flex w-full max-w-connect flex-col gap-5 px-6 pt-2 pb-8 max-sm:px-4">
          <div className="flex flex-col gap-2 text-center">
            <BrandMark size={40} className="mx-auto mb-2" />
            <h1 id="connect-title" className="text-display text-balance text-fg">
              <span className="octo-lead">Connect a provider</span> to start.
            </h1>
            <p className="text-sm text-pretty text-fg-2">{connectSubtitle(all)}</p>
          </div>
          {providers.status === "loading" && (
            <div role="status" aria-busy="true" aria-label="Loading providers" className="octo-in-card overflow-hidden rounded-xl bg-card shadow-card">
              <SkeletonList count={4} size="lg" twoLine shimmer className="p-2" />
            </div>
          )}
          {providers.status === "error" && !list && (
            <Notice
              form="block"
              tone="error"
              title="Couldn't check this computer."
              actions={
                <Button size="sm" onClick={() => void providers.refresh()}>
                  Retry
                </Button>
              }
            >
              {providers.message.replace(/\.$/, "")}. Check that Octo&apos;s local service is running.
            </Notice>
          )}
          {list && all.length === 0 && (
            <Notice
              form="block"
              tone="warn"
              role="status"
              title="No providers are available."
              actions={
                <Button size="sm" onClick={() => void providers.refresh()}>
                  Refresh
                </Button>
              }
            >
              Octo&apos;s local service did not report any providers. Check that it is running and try again.
            </Notice>
          )}
          {list && all.length > 0 && (
            // Decision 91b: list and detail side by side in one tonal frame from 880px of content; below it the list is a page and a row
            // opens the detail as another page with a back control (as Settings → Providers on a phone).
            <div className="octo-in-card grid overflow-hidden rounded-xl bg-card shadow-card @min-[880px]:grid-cols-[var(--spacing-settings-list)_minmax(0,1fr)]">
              <ProviderRows
                framed={false}
                groups={groups}
                selectedId={selected?.id}
                onSelect={(id) => {
                  setPicked(id);
                  setDetailOpen(true);
                }}
                onExpand={setExpanded}
                className={cn("w-full @min-[880px]:border-r @min-[880px]:border-line", detailOpen && "@max-[879px]:hidden")}
              />
              {selected && (
                <div className={cn("flex min-w-0 flex-col", !detailOpen && "@max-[879px]:hidden")}>
                  <div className="px-2 pt-2 @min-[880px]:hidden">
                    <Button variant="quiet" size="sm" icon={ArrowLeft} onClick={() => setDetailOpen(false)}>
                      Providers
                    </Button>
                  </div>
                  <ConnectDetail key={selected.id} provider={selected} framed={false} />
                </div>
              )}
            </div>
          )}
          <p className="text-center text-xs text-fg-3">The first provider you connect runs new projects. Change it later in Settings → Models.</p>
        </div>
      </div>
    </section>
  );
}

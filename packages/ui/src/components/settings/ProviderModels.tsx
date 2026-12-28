import type { Provider } from "@octo/agent-client";
import { RefreshCw } from "lucide-react";
import { memo, useMemo, useState } from "react";
import { agentModelLabel } from "../../lib/models";
import { OPENCODE_API_PROVIDER, foldModels, modelsSummary, refreshProviders } from "../../lib/providers";
import { useAppBridge } from "../../state/app";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { SectionTitle } from "./ProviderParts";

/** Decision 89 d: "Models" — the count and when they were looked up, Refresh, the list folded after six. */
export const ProviderModels = memo(function ProviderModels({ provider: p }: { provider: Provider }) {
  const bridge = useAppBridge();
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [now] = useState(() => Date.now());
  const { shown, hidden } = useMemo(() => foldModels(p.models, open), [p.models, open]);
  const refresh = async () => {
    if (!bridge.refreshProviderModels || refreshing) return;
    setRefreshing(true);
    try {
      await bridge.refreshProviderModels(p.id);
      await refreshProviders(bridge);
    } catch {
      // The list keeps what it had; the harness's reason, if any, arrives as `models_error` on the next read.
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <SectionTitle
          aside={
            (p.kind === "agent" || p.id === OPENCODE_API_PROVIDER) &&
            bridge.refreshProviderModels && (
              <Button variant="quiet" size="xs" icon={RefreshCw} loading={refreshing} onClick={() => void refresh()} className="-mr-2">
                Refresh
              </Button>
            )
          }
        >
          {/* S5: the count and "updated …" are meta in the caption line. */}
          Models · {modelsSummary(p, now)}
        </SectionTitle>
        {p.models_note && <p className="text-xs text-fg-3">{p.models_note}</p>}
      </div>
      {p.models_error && <Notice tone="warn">Could not refresh: {p.models_error.replace(/\.$/, "")}. Showing the earlier list.</Notice>}
      {p.models.length === 0 ? (
        <p className="rounded-md bg-raised px-3 py-2 text-sm text-fg-2">{p.kind === "agent" ? "The agent picks its own model." : "No models listed."}</p>
      ) : (
        <ul className="grid grid-cols-1 gap-2 @md:grid-cols-2 @2xl:grid-cols-3">
          {shown.map((m) => (
            <li key={m.id} title={m.id} className="flex min-h-ctl-md min-w-0 items-center justify-between gap-2 rounded-md bg-raised px-3 py-1.5">
              <span className="min-w-0 truncate text-sm text-fg">{agentModelLabel(m)}</span>
              {(m.id === p.default_model || m.stale) && (
                <span className="flex shrink-0 items-center gap-1.5">
                  {m.id === p.default_model && <span className="rounded-xs bg-active px-1.5 py-0.5 text-xs leading-4 text-fg-2">Default</span>}
                  {m.stale && <span className="text-xs text-fg-3">not listed</span>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {(hidden > 0 || open) && p.models.length > 6 && (
        <Button variant="link" size="xs" onClick={() => setOpen((o) => !o)} className="self-start">
          {open ? "Show fewer" : `Show all ${p.models.length}`}
        </Button>
      )}
    </section>
  );
});

import type { Limit } from "@octo/agent-client";
import { useMemo } from "react";
import { cn } from "../../lib/cn";
import { isPastReset, isStale, limitKindLabel, observedLabel, remainingShare, remainingText, resetLabel, sortLimits, spentShare } from "../../lib/usage";
import { InfoSection } from "../primitives/InfoList";
import { modelLabel } from "../primitives/statusMore";

/** Remaining share below which the meter turns amber (`warn`). */
const WARN_BELOW = 0.25;
/** Remaining share below which the meter turns red (`err`). */
const ERR_BELOW = 0.1;

const PROVIDER_HOSTS: Record<string, string> = {
  "api.anthropic.com": "Anthropic API",
  "openrouter.ai": "OpenRouter",
  "api.openai.com": "OpenAI API",
};

/** Humanized provider name for rate-limit headings ("Anthropic API", "OpenRouter"); unknown hosts stay as-is. */
export function limitProviderName(provider: string): string {
  return PROVIDER_HOSTS[provider] ?? provider;
}

function meterTone(left: number): string {
  if (left < ERR_BELOW) return "bg-err";
  if (left < WARN_BELOW) return "bg-warn";
  return "bg-fg-2";
}

function LimitRow({ limit, now, variant }: { limit: Limit; now: number; variant: "panel" | "settings" }) {
  const left = remainingShare(limit);
  // B43: the bar is what is spent (it grows as the limit is used), the words say what is left.
  const spent = spentShare(limit);
  const stale = isStale(limit.observed_at, now);
  const pastReset = isPastReset(limit.resets_at, now);
  const reset = resetLabel(limit.resets_at, now);
  const provider = limitProviderName(limit.provider);
  const model = modelLabel(limit.model);
  const kind = limitKindLabel(limit.kind);
  const name = `${provider} ${model} ${kind.toLowerCase()}`;
  const exactRemaining = `${limit.remaining?.toLocaleString("en-US") ?? "?"} of ${limit.limit?.toLocaleString("en-US") ?? "?"} left`;
  const resetTooltip = limit.resets_at ? new Date(limit.resets_at).toLocaleString() : undefined;

  return (
    <div
      data-limit
      data-stale={stale ? "" : undefined}
      title={`${provider} (${limit.provider}) · ${limit.model}: ${kind.toLowerCase()}${stale ? " — out of date: no response reported limits for over 10 min" : ""}`}
      className={cn("flex flex-col gap-1.5", variant === "settings" ? "px-settings-inset py-3" : "rounded-sm px-2 py-2")}
    >
      <div className="flex min-h-5 min-w-0 items-baseline justify-between gap-2 text-sm">
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {variant === "settings" ? (
            <>
              <span className={cn("shrink-0 font-medium", pastReset ? "text-fg-2" : "text-fg")}>{provider}</span>
              <span className={cn("min-w-0 truncate", pastReset ? "text-fg-3" : "text-fg-2")}>{model}</span>
              <span className="shrink-0 text-xs text-fg-3">{kind}</span>
            </>
          ) : (
            <>
              <span className={cn("shrink-0", pastReset ? "text-fg-2" : "text-fg")}>{model}</span>
              <span className={cn("min-w-0 truncate", pastReset ? "text-fg-3" : "text-fg-2")}>{kind}</span>
            </>
          )}
        </span>
        <span
          title={exactRemaining}
          className={cn(
            "shrink-0 text-xs tabular-nums",
            pastReset ? "text-fg-3" : left !== null && left < ERR_BELOW ? "text-err" : left !== null && left < WARN_BELOW ? "text-warn" : "text-fg-2",
          )}
        >
          {remainingText(limit)}
        </span>
      </div>
      <span
        {...(limit.limit
          ? { role: "meter", "aria-label": `${name} remaining`, "aria-valuemin": 0, "aria-valuemax": limit.limit, "aria-valuenow": limit.remaining ?? 0 }
          : { "aria-hidden": true })}
        className="block h-1 w-full overflow-hidden rounded-full bg-active"
      >
        {spent !== null && left !== null && (
          <span className={cn("block h-full min-w-0.5 rounded-full", pastReset ? "bg-fg-3" : meterTone(left))} style={{ width: `${spent * 100}%` }} />
        )}
      </span>
      <div className="flex min-h-4 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-fg-3 tabular-nums">
        {reset && <span title={resetTooltip}>{reset}</span>}
        <span>{observedLabel(limit.observed_at, now)}</span>
        {/* Stale is said, not dimmed (decision 36: a dimmed block fell under 4.5:1). */}
        {stale && <span className="ml-auto rounded-xs bg-active px-1.5 py-0.5 text-xs text-fg-2">Stale</span>}
      </div>
    </div>
  );
}

/**
 * Unified API rate-limits list shared by the Usage tab (`variant="panel"`) and Settings → Usage and budget
 * (`variant="settings"`): humanized provider names, 4px usage meter (`bg-active` track with `bg-fg-2` / `bg-warn` <25%
 * remaining / `bg-err` <10% remaining), live reset countdown, observation age, and a "Stale" badge after 10 minutes.
 */
export function LimitsList({ limits, now, variant = "panel" }: { limits: readonly Limit[]; now: number; variant?: "panel" | "settings" }) {
  const sorted = useMemo(() => sortLimits(limits), [limits]);
  const groups = useMemo(() => {
    const by = new Map<string, Limit[]>();
    for (const l of sorted) by.set(l.provider, [...(by.get(l.provider) ?? []), l]);
    return [...by];
  }, [sorted]);

  if (variant === "settings") {
    return (
      <>
        {sorted.map((l) => (
          <LimitRow key={`${l.provider}/${l.model}/${l.kind}/${l.resets_at ?? ""}`} limit={l} now={now} variant="settings" />
        ))}
      </>
    );
  }

  const single = groups.length === 1 ? groups[0] : undefined;
  return (
    <InfoSection
      title="API rate limits"
      aside={single ? <span className="text-xs text-fg-3">{limitProviderName(single[0])}</span> : undefined}
      labelId="usage-api-limits"
    >
      {groups.map(([provider, rows]) => (
        <div key={provider} className="flex flex-col">
          {groups.length > 1 && <div className="px-2 pt-2 text-xs text-fg-3">{limitProviderName(provider)}</div>}
          {rows.map((l) => (
            <LimitRow key={`${l.provider}/${l.model}/${l.kind}/${l.resets_at ?? ""}`} limit={l} now={now} variant="panel" />
          ))}
        </div>
      ))}
    </InfoSection>
  );
}

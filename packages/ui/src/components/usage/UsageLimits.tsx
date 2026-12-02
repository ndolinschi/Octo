import { useApp } from "../../state/app";
import { useNow } from "../../lib/hooks";
import { useDelayedLoading, usePageVisible } from "../../lib/hooksMore";
import { toolTab } from "../../state/workspace/layout";
import { useWorkspace } from "../../state/workspace/WorkspaceProvider";
import { Button } from "../primitives/Button";
import { InfoSection } from "../primitives/InfoList";
import { ListRow } from "../primitives/ListRow";
import { Notice } from "../primitives/Notice";
import { PanelEmpty } from "../primitives/Panel";
import { ProviderMark } from "../primitives/ProviderMark";
import { SkeletonList } from "../primitives/Skeleton";
import { LimitsList } from "../shared/LimitsList";
import { useLimits } from "./useUsage";

/**
 * Limits: API rate limits from `getLimits()` (the latest rate-limit headers the harness saw), rendered via the shared
 * `LimitsList` with humanized provider names, 4px meters, live reset countdowns and "Stale" badges. Plan limits of
 * external (ACP) agents are not readable by the harness, so that section names the agents and says where those limits
 * are shown, without numbers.
 */
export function UsageLimits() {
  const ws = useWorkspace();
  const { config } = useApp();
  // Decision 36: nothing polls or ticks while the Usage tab is hidden (it stays mounted) or the page is.
  const pageVisible = usePageVisible();
  const shown = ws.isVisible(toolTab("usage")) && pageVisible;
  const { limits, agents, agentsRead, retry } = useLimits(shown);
  // Re-test 4 (layout shift): the external-agents section under the limits waits until both lists have answered, so the
  // limits arriving never push it down; the placeholder shows only for a slow answer (no flash).
  const settled = limits.status !== "loading" && agentsRead;
  const slow = useDelayedLoading(!settled);
  const hasLimits = settled && limits.status === "ok" && limits.value.length > 0;
  const now = useNow(true, undefined, !shown || !hasLimits);
  return (
    <>
      {!settled && slow && <SkeletonList count={4} size="md" />}
      {settled && limits.status === "error" && (
        <Notice
          form="block"
          tone="error"
          title="Couldn't read API rate limits"
          actions={
            <Button size="sm" onClick={retry}>
              Retry
            </Button>
          }
        >
          {limits.message}. Check that Octo&apos;s local service is running, then try again.
        </Notice>
      )}
      {settled && limits.status === "ok" && limits.value.length === 0 && (
        // P1: a section with nothing to show says so in the frame's one empty line, under its caption like the others.
        <InfoSection title="API rate limits" labelId="usage-limits-none">
          <div data-limits-empty>
            <PanelEmpty>
              {config?.router
                ? "No API rate limits reported: the provider behind the router (for example OpenRouter) doesn't send them."
                : "None yet. API rate limits appear after a model answer that includes them."}
            </PanelEmpty>
          </div>
        </InfoSection>
      )}
      {settled && limits.status === "ok" && limits.value.length > 0 && <LimitsList limits={limits.value} now={now} variant="panel" />}
      {settled && limits.status !== "error" && (
        <InfoSection title="Subscription limits of coding agents" labelId="usage-plan-limits">
          {agents.map((a) => (
            <ListRow
              key={a.id}
              size="md"
              leading={<ProviderMark id={a.id} label={a.label} className="text-fg-3" />}
              title={a.label}
              meta="Coding agent"
              tone="quiet"
            />
          ))}
          <p className="px-2 pt-1 text-xs text-fg-3">
            {agents.length
              ? "Subscription limits (5-hour, weekly) are shown by each agent's own app; Octo can't read them."
              : "No coding agents are available."}
          </p>
        </InfoSection>
      )}
    </>
  );
}

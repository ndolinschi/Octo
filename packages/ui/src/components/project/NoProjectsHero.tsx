import { Plus } from "lucide-react";
import { cn } from "../../lib/cn";
import { STREAK_BAND } from "../../lib/streakPresets";
import { useApp } from "../../state/app";
import { BrandMark } from "../primitives/BrandMark";
import { Button } from "../primitives/Button";
import { StreakLayer } from "../primitives/StreakLayer";

/** No projects yet: the streak band, then the mark, what Octo is in one line and the one action (decision 91a: nothing on the band). */
export function NoProjectsHero({ onCreate }: { onCreate(): void }) {
  const { theme, backdrop } = useApp();
  return (
    // Decision 50: the streak is fixed to the panel (outside the scroller); the content scrolls only when it must.
    <section aria-labelledby="hero-title" data-hero className="relative flex h-full flex-col overflow-hidden">
      {backdrop !== "off" && <StreakLayer preset={STREAK_BAND} theme={theme} mono={backdrop === "mono"} />}
      <div aria-hidden className={cn("shrink-0", backdrop === "off" ? "h-0" : "h-(--octo-band-h)")} />
      <div data-start-scroll className="relative grid min-h-0 flex-1 place-items-center overflow-x-hidden overflow-y-auto overscroll-none px-6">
        <div className="w-full max-w-[440px] pb-8 text-center">
          <BrandMark size={48} className="mx-auto mb-5" />
          {/* Decision 28: the lead-in muted, the statement in fg — one sentence. */}
          <h1 id="hero-title" className="text-display text-balance text-fg">
            <span className="octo-lead">Welcome to Octo.</span> Pick a folder to start.
          </h1>
          <p className="mt-2 text-sm text-pretty text-fg-2">Run several coding agents side by side in your own code. Octo tells you when one needs you.</p>
          <Button variant="primary" icon={Plus} onClick={onCreate} className="mt-6">
            New project
          </Button>
        </div>
      </div>
    </section>
  );
}

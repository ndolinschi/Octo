import { Clock, Library, SlidersHorizontal, type LucideIcon } from "lucide-react";
import type { BotTabSection } from "../../state/workspace/layout";

export const BOT_SECTION_TABS: Record<BotTabSection, { label: string; icon: LucideIcon; purpose: string }> = {
  config: { label: "Config", icon: SlidersHorizontal, purpose: "Identity, instructions, model, permissions, and workspace." },
  routines: { label: "Routines", icon: Clock, purpose: "Scheduled, webhook, and workspace-event runs." },
  library: { label: "Library", icon: Library, purpose: "Media, files, pages, and links saved by this bot." },
};

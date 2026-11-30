import { BookOpen, Bot, Code2, Cpu, Globe, Mail, Radar, Shield, Sparkles, Star, Terminal, type LucideIcon } from "lucide-react";
import type { BotAvatarColor, BotAvatarIcon, BotRole } from "@octo/agent-client";
import { cn } from "../../lib/cn";

const ICON_MAP: Record<BotAvatarIcon, LucideIcon> = {
  bot: Bot,
  sparkles: Sparkles,
  terminal: Terminal,
  globe: Globe,
  shield: Shield,
  mail: Mail,
  radar: Radar,
  cpu: Cpu,
  code: Code2,
  book: BookOpen,
};

const COLOR_MAP: Record<BotAvatarColor, { bg: string; fg: string; ring: string }> = {
  accent: { bg: "bg-accent/15", fg: "text-accent", ring: "ring-accent/30" },
  violet: { bg: "bg-[#9a8cff]/15", fg: "text-[#9a8cff]", ring: "ring-[#9a8cff]/30" },
  emerald: { bg: "bg-ok/15", fg: "text-ok", ring: "ring-ok/30" },
  amber: { bg: "bg-warn/15", fg: "text-warn", ring: "ring-warn/30" },
  rose: { bg: "bg-err/15", fg: "text-err", ring: "ring-err/30" },
  cyan: { bg: "bg-[#4fb8b0]/15", fg: "text-[#4fb8b0]", ring: "ring-[#4fb8b0]/30" },
  slate: { bg: "bg-raised", fg: "text-fg-2", ring: "ring-line-strong" },
};

const SIZE_MAP = {
  sm: { box: "size-6 rounded-md", icon: 14, badge: "size-3 -right-0.5 -bottom-0.5", star: 8 },
  md: { box: "size-8 rounded-lg", icon: 16, badge: "size-3.5 -right-0.5 -bottom-0.5", star: 9 },
  lg: { box: "size-11 rounded-xl", icon: 20, badge: "size-4 -right-0.5 -bottom-0.5", star: 10 },
} as const;

export const BOT_AVATAR_ICONS: readonly BotAvatarIcon[] = ["bot", "sparkles", "code", "terminal", "radar", "globe", "shield", "mail", "cpu", "book"];

export const BOT_AVATAR_COLORS: readonly BotAvatarColor[] = ["accent", "violet", "emerald", "amber", "rose", "cyan", "slate"];

/**
 * Geometric Octo-native bot identity mark: lucide glyph inside a tinted surface with a subtle ring.
 * Hub bots display a corner star badge; respects all dark and light Octo themes.
 */
export function BotAvatar(props: { icon?: BotAvatarIcon; color?: BotAvatarColor; role?: BotRole; size?: "sm" | "md" | "lg"; className?: string }) {
  const Icon = ICON_MAP[props.icon ?? "bot"];
  const palette = COLOR_MAP[props.color ?? "accent"];
  const sz = SIZE_MAP[props.size ?? "sm"];
  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center ring-1 ring-inset",
        sz.box,
        palette.bg,
        palette.fg,
        palette.ring,
        props.className,
      )}
    >
      <Icon size={sz.icon} />
      {props.role === "hub" && (
        <span className={cn("absolute inline-flex items-center justify-center rounded-full bg-panel text-warn ring-1 ring-panel", sz.badge)}>
          <Star size={sz.star} className="fill-current" />
        </span>
      )}
    </span>
  );
}

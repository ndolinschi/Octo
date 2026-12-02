import type { BotAvatarColor, BotAvatarIcon } from "@octo/agent-client";
import { memo, useRef, type KeyboardEvent } from "react";
import { cn } from "../../lib/cn";
import { listKeyTarget } from "../../lib/focus";
import type { GlyphState } from "../../lib/stateGlyph";
import { Button } from "../primitives/Button";

export type BotAvatarShape = "orb" | "splat" | "blob" | "rect" | "pebble" | "diamond" | "clover" | "hex";

type ShapeDef = {
  id: BotAvatarShape;
  label: string;
  body: string;
  /** Eye placement on the 24x24 viewBox (center-right playful gaze like Grok Bot / Octo Bot). */
  eyes: { lx: number; ly: number; rx: number; ry: number; tilt: number };
};

export const BOT_AVATAR_SHAPES: readonly ShapeDef[] = [
  {
    id: "orb",
    label: "Orb",
    body: "M12 2.2a9.8 9.8 0 1 0 0 19.6 9.8 9.8 0 1 0 0-19.6Z",
    eyes: { lx: 11.4, ly: 9.2, rx: 15.1, ry: 8.6, tilt: -12 },
  },
  {
    id: "splat",
    label: "Splat",
    body: "M9.3 3.2c1.1-1.3 3.1-1.1 3.9.4l.7 1.3c.6 1.1 2 1.4 3 .8l1.2-.8c1.5-.9 3.4.3 3.1 2l-.3 1.4c-.3 1.2.4 2.4 1.6 2.8 1.6.6 1.9 2.8.4 3.8l-1.2.8c-1 .7-1.3 2-.7 3.1l.7 1.2c.8 1.5-.4 3.3-2.1 2.9l-1.4-.3c-1.2-.3-2.4.4-2.8 1.6-.6 1.5-2.8 1.7-3.7.3l-.8-1.2c-.7-1-2.1-1.3-3.1-.7l-1.2.7c-1.5.9-3.3-.4-3-2.1l.3-1.4c.3-1.2-.5-2.4-1.6-2.8-1.5-.6-1.7-2.8-.3-3.7l1.2-.8c1-.7 1.3-2 .7-3.1l-.7-1.2c-.9-1.5.4-3.3 2.1-3l1.4.3c1.2.3 2.4-.5 2.8-1.6l.5-1.1Z",
    eyes: { lx: 10.6, ly: 10.1, rx: 14.2, ry: 9.5, tilt: -10 },
  },
  {
    id: "blob",
    label: "Blob",
    body: "M7.2 4.3c3-1.8 7.6-1.7 10.2.5 2.7 2.2 4.3 5.6 3.4 8.9-.8 3.2-3.9 5.6-7.4 6.5-3.5.9-7.6.2-9.8-2.4-2.2-2.7-2.1-6.9-.6-9.9.9-1.7 2.2-2.7 4.2-3.6Z",
    eyes: { lx: 11.1, ly: 9.7, rx: 14.7, ry: 9.2, tilt: -10 },
  },
  {
    id: "rect",
    label: "Rectangle",
    body: "M6.5 4h11A4.5 4.5 0 0 1 22 8.5v7a4.5 4.5 0 0 1-4.5 4.5h-11A4.5 4.5 0 0 1 2 15.5v-7A4.5 4.5 0 0 1 6.5 4Z",
    eyes: { lx: 11.2, ly: 9.6, rx: 14.9, ry: 9.6, tilt: -4 },
  },
  {
    id: "pebble",
    label: "Pebble",
    body: "M9.8 3.1c2.1-.9 4.6-.3 6.2 1.4l3.6 3.9c1.5 1.7 1.8 4.3.5 6.2l-2.3 3.5c-1.2 1.8-3.4 2.8-5.7 2.5l-4.6-.6c-2.3-.3-4.1-2.2-4.3-4.5l-.4-4.3c-.2-2.3.9-4.5 2.9-5.6l4.1-2.5Z",
    eyes: { lx: 10.7, ly: 9.8, rx: 14.3, ry: 9.3, tilt: -11 },
  },
  {
    id: "diamond",
    label: "Diamond",
    body: "M9.9 3.3a3 3 0 0 1 4.2 0l6.6 6.6a3 3 0 0 1 0 4.2l-6.6 6.6a3 3 0 0 1-4.2 0l-6.6-6.6a3 3 0 0 1 0-4.2l6.6-6.6Z",
    eyes: { lx: 10.6, ly: 9.8, rx: 14.2, ry: 9.4, tilt: -8 },
  },
  {
    id: "clover",
    label: "Clover",
    body: "M12 2.4c2.8 0 4.9 2.2 4.9 4.8 2.6.1 4.7 2.2 4.7 4.8s-2.1 4.7-4.7 4.8c0 2.6-2.1 4.8-4.9 4.8s-4.9-2.2-4.9-4.8c-2.6-.1-4.7-2.2-4.7-4.8s2.1-4.7 4.7-4.8c0-2.6 2.1-4.8 4.9-4.8Z",
    eyes: { lx: 10.5, ly: 9.7, rx: 14.1, ry: 9.3, tilt: -8 },
  },
  {
    id: "hex",
    label: "Hexagon",
    body: "M10.1 2.9a3.8 3.8 0 0 1 3.8 0l5.4 3.1a3.8 3.8 0 0 1 1.9 3.3v5.4a3.8 3.8 0 0 1-1.9 3.3l-5.4 3.1a3.8 3.8 0 0 1-3.8 0l-5.4-3.1a3.8 3.8 0 0 1-1.9-3.3V9.3A3.8 3.8 0 0 1 4.7 6l5.4-3.1Z",
    eyes: { lx: 10.6, ly: 9.7, rx: 14.2, ry: 9.4, tilt: -6 },
  },
] as const;

const SHAPE_MAP = new Map<BotAvatarShape, ShapeDef>(BOT_AVATAR_SHAPES.map((s) => [s.id, s]));

const LEGACY_TO_SHAPE: Record<BotAvatarIcon, BotAvatarShape> = {
  orb: "orb",
  splat: "splat",
  blob: "blob",
  rect: "rect",
  pebble: "pebble",
  diamond: "diamond",
  clover: "clover",
  hex: "hex",
  bot: "orb",
  sparkles: "splat",
  terminal: "pebble",
  radar: "blob",
  code: "rect",
  cpu: "hex",
  globe: "clover",
  shield: "diamond",
  mail: "rect",
  book: "pebble",
};

export function normalizeBotAvatarShape(icon: BotAvatarIcon | undefined): BotAvatarShape {
  if (!icon) return "orb";
  return LEGACY_TO_SHAPE[icon];
}

type ColorDef = {
  id: BotAvatarColor;
  label: string;
  fill: string;
  eye: string;
};

const DEFAULT_SHAPE: ShapeDef = BOT_AVATAR_SHAPES[0] ?? {
  id: "orb",
  label: "Orb",
  body: "M12 2.2a9.8 9.8 0 1 0 0 19.6 9.8 9.8 0 1 0 0-19.6Z",
  eyes: { lx: 11.4, ly: 9.2, rx: 15.1, ry: 8.6, tilt: -12 },
};

const DEFAULT_COLOR: ColorDef = { id: "ivory", label: "Ink", fill: "var(--octo-fg)", eye: "var(--octo-panel)" };

export const BOT_AVATAR_COLORS: readonly ColorDef[] = [
  DEFAULT_COLOR,
  { id: "violet", label: "Violet", fill: "#8b5cf6", eye: "#171221" },
  { id: "amber", label: "Ochre", fill: "#a87043", eye: "#1e1610" },
  { id: "emerald", label: "Mint", fill: "#14b88a", eye: "#0d1f1a" },
  { id: "cyan", label: "Cyan", fill: "#22a7d0", eye: "#0d1c22" },
  { id: "accent", label: "Cobalt", fill: "#5b7cf6", eye: "#111626" },
  { id: "rose", label: "Coral", fill: "#e25874", eye: "#221116" },
  { id: "slate", label: "Stone", fill: "#7c8696", eye: "#14171c" },
] as const;

const COLOR_MAP = new Map<BotAvatarColor, ColorDef>(BOT_AVATAR_COLORS.map((c) => [c.id, c]));

function colorDef(color: BotAvatarColor | undefined): ColorDef {
  return (color ? COLOR_MAP.get(color) : undefined) ?? DEFAULT_COLOR;
}

/**
 * Playful Grok-style geometric & organic bot avatar with twin pill eyes and an optional
 * bottom-right static status dot when the bot is actively working or waiting for input.
 */
export const BotAvatar = memo(function BotAvatar(props: {
  icon?: BotAvatarIcon | undefined;
  color?: BotAvatarColor | undefined;
  size?: number | undefined;
  glyph?: GlyphState | null | undefined;
  className?: string | undefined;
}) {
  const size = props.size ?? 16;
  const shape = SHAPE_MAP.get(normalizeBotAvatarShape(props.icon)) ?? DEFAULT_SHAPE;
  const pal = colorDef(props.color);
  const { lx, ly, rx, ry, tilt } = shape.eyes;
  const badgeTone =
    props.glyph === "failed"
      ? "bg-err"
      : props.glyph === "needs"
        ? "bg-warn"
        : props.glyph === "working"
          ? "bg-accent"
          : props.glyph === "queued"
            ? "bg-fg-3"
            : null;

  return (
    <span
      aria-hidden
      data-bot-avatar={shape.id}
      style={{ width: size, height: size }}
      className={cn("relative inline-grid shrink-0 place-items-center", props.className)}
    >
      <svg viewBox="0 0 24 24" width={size} height={size} className="block overflow-visible">
        <path d={shape.body} fill={pal.fill} />
        <g transform={`rotate(${tilt} ${(lx + rx) / 2} ${(ly + ry) / 2})`}>
          <rect x={lx - 1.1} y={ly - 2.3} width="2.2" height="4.8" rx="1.1" fill={pal.eye} />
          <rect x={rx - 1.1} y={ry - 2.3} width="2.2" height="4.8" rx="1.1" fill={pal.eye} />
        </g>
      </svg>
      {badgeTone && (
        <span
          className={cn(
            "pointer-events-none absolute -right-0.5 -bottom-0.5 rounded-full ring-[1.5px] ring-panel",
            size <= 18 ? "size-1.5" : "size-2",
            badgeTone,
          )}
        />
      )}
    </span>
  );
});

/**
 * Compact shape + color picker for Bot Config and New Bot dialogs.
 */
export const BotAvatarPicker = memo(function BotAvatarPicker(props: {
  icon: BotAvatarIcon;
  color: BotAvatarColor;
  onChangeIcon(icon: BotAvatarIcon): void;
  onChangeColor(color: BotAvatarColor): void;
  disabled?: boolean | undefined;
}) {
  const activeShape = normalizeBotAvatarShape(props.icon);
  const activeColor = COLOR_MAP.has(props.color) ? props.color : "ivory";
  const disabled = props.disabled === true;
  const shapeGroupRef = useRef<HTMLDivElement>(null);
  const colorGroupRef = useRef<HTMLDivElement>(null);

  const onShapeKey = (e: KeyboardEvent) => {
    if (disabled) return;
    const key = e.key === "ArrowRight" ? "ArrowDown" : e.key === "ArrowLeft" ? "ArrowUp" : e.key;
    const at = Math.max(
      0,
      BOT_AVATAR_SHAPES.findIndex((s) => s.id === activeShape),
    );
    const to = listKeyTarget(key, at, BOT_AVATAR_SHAPES.length);
    const next = to === null ? undefined : BOT_AVATAR_SHAPES[to];
    if (!next) return;
    e.preventDefault();
    props.onChangeIcon(next.id);
    shapeGroupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to ?? 0]?.focus();
  };

  const onColorKey = (e: KeyboardEvent) => {
    if (disabled) return;
    const key = e.key === "ArrowRight" ? "ArrowDown" : e.key === "ArrowLeft" ? "ArrowUp" : e.key;
    const at = Math.max(
      0,
      BOT_AVATAR_COLORS.findIndex((c) => c.id === activeColor),
    );
    const to = listKeyTarget(key, at, BOT_AVATAR_COLORS.length);
    const next = to === null ? undefined : BOT_AVATAR_COLORS[to];
    if (!next) return;
    e.preventDefault();
    props.onChangeColor(next.id);
    colorGroupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to ?? 0]?.focus();
  };

  return (
    <div data-bot-avatar-picker className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="grid size-10 shrink-0 place-items-center rounded-md bg-raised">
        <BotAvatar icon={activeShape} color={activeColor} size={24} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div ref={shapeGroupRef} role="radiogroup" tabIndex={-1} aria-label="Avatar shape" onKeyDown={onShapeKey} className="flex flex-wrap gap-1.5">
          {BOT_AVATAR_SHAPES.map((s) => {
            const selected = activeShape === s.id;
            return (
              <Button
                key={s.id}
                variant="quiet"
                size="md"
                role="radio"
                aria-checked={selected}
                aria-label={s.label}
                title={s.label}
                tabIndex={!disabled && selected ? 0 : -1}
                disabled={disabled}
                onClick={() => props.onChangeIcon(s.id)}
                className={cn("w-ctl-md px-0", selected ? "bg-active shadow-tab" : "bg-panel hover:bg-hover")}
              >
                <BotAvatar icon={s.id} color={activeColor} size={18} />
              </Button>
            );
          })}
        </div>
        <div
          ref={colorGroupRef}
          role="radiogroup"
          tabIndex={-1}
          aria-label="Avatar color"
          onKeyDown={onColorKey}
          className="flex flex-wrap items-center gap-1.5"
        >
          {BOT_AVATAR_COLORS.map((c) => {
            const selected = activeColor === c.id;
            return (
              <Button
                key={c.id}
                variant="quiet"
                size="xs"
                role="radio"
                aria-checked={selected}
                aria-label={c.label}
                title={c.label}
                tabIndex={!disabled && selected ? 0 : -1}
                disabled={disabled}
                onClick={() => props.onChangeColor(c.id)}
                className={cn("w-ctl-xs rounded-full px-0", selected && "bg-active ring-1 ring-fg")}
              >
                <span style={{ backgroundColor: c.fill }} className="size-4 rounded-full" />
              </Button>
            );
          })}
        </div>
      </div>
    </div>
  );
});

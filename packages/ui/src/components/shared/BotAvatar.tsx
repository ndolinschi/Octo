import type { BotAvatarColor, BotAvatarIcon } from "@octo/agent-client";
import { Shuffle } from "lucide-react";
import { memo, useId, useMemo, useRef, type KeyboardEvent } from "react";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_EXPRESSIONS,
  BOT_AVATAR_SHAPES,
  botAvatarColorDef,
  botAvatarShapeDef,
  formatBotAvatarIcon,
  parseBotAvatarIcon,
  randomBotAvatarSpec,
  type BotAvatarExpression,
} from "../../lib/botAvatar";
import { cn } from "../../lib/cn";
import { listKeyTarget } from "../../lib/focus";
import type { GlyphState } from "../../lib/stateGlyph";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Segmented } from "../primitives/Segmented";

const EXPRESSION_OPTIONS: readonly { id: BotAvatarExpression; label: string }[] = BOT_AVATAR_EXPRESSIONS.map((e) => ({
  id: e.id,
  label: e.label,
}));

function CutoutEyes({ expression, cx, cy }: { expression: BotAvatarExpression; cx: number; cy: number }) {
  switch (expression) {
    case "calm":
      return (
        <>
          <rect x={cx - 4} y={cy - 2.4} width={2.4} height={4.8} rx={1.2} fill="black" />
          <rect x={cx + 1.6} y={cy - 2.4} width={2.4} height={4.8} rx={1.2} fill="black" />
        </>
      );
    case "happy":
      return (
        <>
          <path d={`M${cx - 4.7} ${cy + 0.6}A2 2.3 0 0 1 ${cx - 0.9} ${cy + 0.6}`} stroke="black" strokeWidth={2.1} strokeLinecap="round" fill="none" />
          <path d={`M${cx + 0.9} ${cy + 0.6}A2 2.3 0 0 1 ${cx + 4.7} ${cy + 0.6}`} stroke="black" strokeWidth={2.1} strokeLinecap="round" fill="none" />
        </>
      );
    case "curious":
      return (
        <>
          <rect x={cx - 3.3} y={cy - 2.4} width={2.3} height={4.8} rx={1.15} fill="black" />
          <rect x={cx + 1.8} y={cy - 2.9} width={2.2} height={4.5} rx={1.1} fill="black" />
        </>
      );
    case "wink":
      return (
        <>
          <rect x={cx - 4} y={cy - 2.4} width={2.4} height={4.8} rx={1.2} fill="black" />
          <path d={`M${cx + 1.1} ${cy + 0.4}A1.9 2 0 0 1 ${cx + 4.7} ${cy + 0.4}`} stroke="black" strokeWidth={2.1} strokeLinecap="round" fill="none" />
        </>
      );
  }
}

/**
 * Frameless Grok-style organic bot silhouette with true SVG `<mask>` cut-out eyes,
 * sculptural specular sheen at larger sizes, and an optional bottom-right status dot.
 */
export const BotAvatar = memo(function BotAvatar(props: {
  icon?: BotAvatarIcon | undefined;
  color?: BotAvatarColor | undefined;
  size?: number | undefined;
  glyph?: GlyphState | null | undefined;
  className?: string | undefined;
}) {
  const size = props.size ?? 16;
  const uid = useId();
  const maskId = `${uid}-mask`;
  const sheenId = `${uid}-sheen`;
  const parsed = useMemo(() => parseBotAvatarIcon(props.icon), [props.icon]);
  const shapeDef = botAvatarShapeDef(parsed.shape);
  const colorDef = botAvatarColorDef(props.color);
  const { cx, cy, tilt } = shapeDef.eyes;
  const showSheen = size >= 24;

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
      data-bot-avatar={`${parsed.shape}:${parsed.expression}`}
      style={{ width: size, height: size }}
      className={cn("relative inline-grid shrink-0 place-items-center", props.className)}
    >
      <svg viewBox="0 0 24 24" width={size} height={size} className="block size-full overflow-visible select-none">
        <defs>
          <mask id={maskId}>
            <rect width="24" height="24" fill="white" />
            <g transform={tilt ? `rotate(${tilt} ${cx} ${cy})` : undefined}>
              <CutoutEyes expression={parsed.expression} cx={cx} cy={cy} />
            </g>
          </mask>
          {showSheen && (
            <radialGradient id={sheenId} cx="32%" cy="24%" r="72%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.22" />
              <stop offset="55%" stopColor="#ffffff" stopOpacity="0.04" />
              <stop offset="100%" stopColor="#000000" stopOpacity="0.08" />
            </radialGradient>
          )}
        </defs>
        <g mask={`url(#${maskId})`}>
          <path d={shapeDef.body} transform={shapeDef.transform} fill={colorDef.fill} />
          {showSheen && <path d={shapeDef.body} transform={shapeDef.transform} fill={`url(#${sheenId})`} />}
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
 * Grok Bot character picker: expression tabs, Shuffle button, 8 frameless shape tiles, and 10 color swatches
 * for Bot Config and New Bot dialogs.
 */
export const BotAvatarPicker = memo(function BotAvatarPicker(props: {
  icon: BotAvatarIcon;
  color: BotAvatarColor;
  onChangeIcon(icon: BotAvatarIcon): void;
  onChangeColor(color: BotAvatarColor): void;
  disabled?: boolean | undefined;
}) {
  const { shape: activeShape, expression: activeExpression } = parseBotAvatarIcon(props.icon);
  const colorDef = botAvatarColorDef(props.color);
  const activeColor = colorDef.id;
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
    props.onChangeIcon(formatBotAvatarIcon(next.id, activeExpression));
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
    <div data-bot-avatar-picker className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
      <div
        style={{ backgroundColor: `color-mix(in srgb, ${colorDef.tint} 14%, var(--octo-panel))` }}
        className="grid size-12 shrink-0 place-items-center rounded-xl shadow-card"
      >
        <BotAvatar icon={props.icon} color={activeColor} size={36} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Segmented
            size="xs"
            label="Avatar expression"
            options={EXPRESSION_OPTIONS}
            value={activeExpression}
            disabled={disabled}
            onChange={(nextExpr) => props.onChangeIcon(formatBotAvatarIcon(activeShape, nextExpr))}
          />
          <IconButton
            icon={Shuffle}
            size="xs"
            label="Shuffle avatar"
            disabled={disabled}
            onClick={() => {
              const next = randomBotAvatarSpec({ icon: props.icon, color: activeColor });
              props.onChangeIcon(next.icon);
              props.onChangeColor(next.color);
            }}
          />
        </div>

        <div ref={shapeGroupRef} role="radiogroup" tabIndex={-1} aria-label="Avatar shape" onKeyDown={onShapeKey} className="flex flex-wrap gap-1.5">
          {BOT_AVATAR_SHAPES.map((s) => {
            const tileIcon = formatBotAvatarIcon(s.id, activeExpression);
            const selected = activeShape === s.id;
            return (
              <Button
                key={s.id}
                variant="quiet"
                size="md"
                role="radio"
                data-avatar-preset=""
                aria-checked={selected}
                aria-label={s.label}
                title={s.label}
                tabIndex={!disabled && selected ? 0 : -1}
                disabled={disabled}
                onClick={() => props.onChangeIcon(tileIcon)}
                className={cn("size-8 px-0!", selected ? "bg-active ring-1 ring-fg" : "bg-panel shadow-card hover:bg-hover")}
              >
                <BotAvatar icon={tileIcon} color={activeColor} size={22} />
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
                data-avatar-swatch=""
                aria-checked={selected}
                aria-label={c.label}
                title={c.label}
                tabIndex={!disabled && selected ? 0 : -1}
                disabled={disabled}
                onClick={() => props.onChangeColor(c.id)}
                className={cn("size-6 rounded-full! px-0!", selected && "bg-active ring-1 ring-fg")}
              >
                <span style={{ backgroundColor: c.swatch }} className="block size-4 shrink-0 rounded-full ring-1 ring-black/15 ring-inset" />
              </Button>
            );
          })}
        </div>
      </div>
    </div>
  );
});

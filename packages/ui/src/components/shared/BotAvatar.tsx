import type { BotAvatarColor, BotAvatarIcon, BotAvatarStyle } from "@octo/agent-client";
import { Shuffle } from "lucide-react";
import { memo, useMemo, useRef, type KeyboardEvent } from "react";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_STYLES,
  botAvatarColorDef,
  botAvatarDataUri,
  formatBotAvatarIcon,
  parseBotAvatarIcon,
  randomBotAvatarSeed,
} from "../../lib/botAvatar";
import { cn } from "../../lib/cn";
import { listKeyTarget } from "../../lib/focus";
import type { GlyphState } from "../../lib/stateGlyph";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import { Segmented } from "../primitives/Segmented";

const STYLE_OPTIONS: readonly { id: BotAvatarStyle; label: string }[] = BOT_AVATAR_STYLES.map((s) => ({ id: s.id, label: s.label }));

/**
 * Deterministic offline DiceBear SVG bot avatar with an optional bottom-right status dot
 * when the bot is actively working, waiting for input, queued, or failed.
 */
export const BotAvatar = memo(function BotAvatar(props: {
  icon?: BotAvatarIcon | undefined;
  color?: BotAvatarColor | undefined;
  size?: number | undefined;
  glyph?: GlyphState | null | undefined;
  className?: string | undefined;
}) {
  const size = props.size ?? 16;
  const { parsed, uri } = useMemo(
    () => ({ parsed: parseBotAvatarIcon(props.icon), uri: botAvatarDataUri(props.icon, props.color) }),
    [props.icon, props.color],
  );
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
      data-bot-avatar={`${parsed.style}:${parsed.seed}`}
      style={{ width: size, height: size }}
      className={cn("relative inline-grid shrink-0 place-items-center", props.className)}
    >
      <img
        src={uri}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className="block size-full rounded-[26%] object-cover ring-1 ring-white/10 select-none ring-inset"
      />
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
 * Style tabs, clickable preset grid, Shuffle button, and circular color swatches for Bot Config and New Bot dialogs.
 */
export const BotAvatarPicker = memo(function BotAvatarPicker(props: {
  icon: BotAvatarIcon;
  color: BotAvatarColor;
  onChangeIcon(icon: BotAvatarIcon): void;
  onChangeColor(color: BotAvatarColor): void;
  disabled?: boolean | undefined;
}) {
  const { style: activeStyle, seed: activeSeed } = parseBotAvatarIcon(props.icon);
  const activeColor = botAvatarColorDef(props.color).id;
  const disabled = props.disabled === true;
  const styleDef = BOT_AVATAR_STYLES.find((s) => s.id === activeStyle) ?? BOT_AVATAR_STYLES[0];
  const seeds = styleDef?.seeds ?? [];
  const presetGroupRef = useRef<HTMLDivElement>(null);
  const colorGroupRef = useRef<HTMLDivElement>(null);

  const onPresetKey = (e: KeyboardEvent) => {
    if (disabled || seeds.length === 0) return;
    const key = e.key === "ArrowRight" ? "ArrowDown" : e.key === "ArrowLeft" ? "ArrowUp" : e.key;
    const at = Math.max(0, seeds.indexOf(activeSeed));
    const to = listKeyTarget(key, at, seeds.length);
    const nextSeed = to === null ? undefined : seeds[to];
    if (!nextSeed) return;
    e.preventDefault();
    props.onChangeIcon(formatBotAvatarIcon(activeStyle, nextSeed));
    presetGroupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]')[to ?? 0]?.focus();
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
      <div className="grid size-12 shrink-0 place-items-center rounded-lg bg-raised ring-1 ring-line">
        <BotAvatar icon={props.icon} color={activeColor} size={40} />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <Segmented
            size="xs"
            label="Avatar style"
            options={STYLE_OPTIONS}
            value={activeStyle}
            disabled={disabled}
            onChange={(nextStyle) => {
              const target = BOT_AVATAR_STYLES.find((s) => s.id === nextStyle);
              const firstSeed = target?.seeds[0] ?? "nova";
              props.onChangeIcon(formatBotAvatarIcon(nextStyle, firstSeed));
            }}
          />
          <IconButton
            icon={Shuffle}
            size="xs"
            label="Shuffle avatar"
            disabled={disabled}
            onClick={() => props.onChangeIcon(formatBotAvatarIcon(activeStyle, randomBotAvatarSeed()))}
          />
        </div>

        <div ref={presetGroupRef} role="radiogroup" tabIndex={-1} aria-label="Avatar preset" onKeyDown={onPresetKey} className="flex flex-wrap gap-1.5">
          {seeds.map((seed, idx) => {
            const presetIcon = formatBotAvatarIcon(activeStyle, seed);
            const selected = activeSeed === seed;
            const tabStop = !disabled && (selected || (idx === 0 && !seeds.includes(activeSeed)));
            return (
              <Button
                key={seed}
                variant="quiet"
                size="md"
                role="radio"
                aria-checked={selected}
                aria-label={`${styleDef?.label ?? activeStyle} ${seed}`}
                title={`${styleDef?.label ?? activeStyle} · ${seed}`}
                tabIndex={tabStop ? 0 : -1}
                disabled={disabled}
                onClick={() => props.onChangeIcon(presetIcon)}
                className={cn("size-9! px-0!", selected ? "bg-active ring-1 ring-fg" : "bg-panel hover:bg-hover")}
              >
                <BotAvatar icon={presetIcon} color={activeColor} size={26} />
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
                className={cn("size-6! rounded-full! px-0!", selected && "bg-active ring-1 ring-fg")}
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

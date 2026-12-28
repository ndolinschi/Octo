import { X } from "lucide-react";
import { memo, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { cn } from "../../lib/cn";
import { MOD_LABEL as MOD } from "../../lib/keys";
import { closable, type TabId } from "../../state/workspace/layout";
import { domId } from "../../state/workspace/ids";
import { Glyph } from "../primitives/Glyph";
import { IconButton } from "../primitives/IconButton";
import { StateGlyph } from "../primitives/StateGlyph";
import { CommentCount, commentsDescription } from "../files/CommentCount";
import { holdTouch } from "./drag";
import { TAB_MAX, TAB_MIN } from "../../state/workspace/tabStrip";
import { renderBotAvatar } from "../../state/botTabs";
import type { TabInfo } from "./tabInfo";

type TabProps = {
  tab: TabId;
  info: TabInfo;
  selected: boolean;
  focusedGroup: boolean;
  /** Live displacement while a drag makes room (px), or the dragged tab's own offset. */
  shift: number;
  /** The strip is short (decision 90): an inactive tab keeps no close place; its close button shows over the end of the title. */
  overlayClose: boolean;
  /** C2: the narrowest it is drawn (its whole title and close place, or `TAB_FLOOR` for a long title); TAB_MIN by default. */
  minWidth?: number;
  /** Whether this tab can be closed right now (defaults to `closable(tab)`). */
  canClose?: boolean;
  /** Optional deterministic session tint slot (`0..7`); omitted when session tab tints are off or tab is project-wide. */
  tint?: number | undefined;
  dragging: "self-attached" | "self-detached" | "other" | null;
  onPress(e: PointerEvent, tab: TabId, label: string): void;
  onActivate(tab: TabId): void;
  onClose(tab: TabId): void;
  /** Double-click: maximise or restore the tab's group (decision 78). */
  onMaximise(tab: TabId): void;
  onMenu(tab: TabId, x: number, y: number): void;
  onKeyDown(e: KeyboardEvent, tab: TabId): void;
};

function sameTabInfo(a: TabInfo, b: TabInfo): boolean {
  if (a === b) return true;
  if (
    a.label !== b.label ||
    a.detail !== b.detail ||
    a.name !== b.name ||
    a.title !== b.title ||
    a.icon !== b.icon ||
    a.status !== b.status ||
    a.glyph !== b.glyph ||
    a.comments !== b.comments
  )
    return false;
  if (a.avatar === b.avatar) return true;
  if (!a.avatar || !b.avatar) return false;
  return a.avatar.icon === b.avatar.icon && a.avatar.color === b.avatar.color && a.avatar.glyph === b.avatar.glyph;
}

/**
 * One tab (decision 25). 28px, radius 6; 8 [16px leading slot] 8 [label] 8 … [16px trailing slot] 8. The leading slot
 * holds the kind icon, or the state ring for an Orchestrator / Agent tab that is not idle (decision 29). The trailing
 * slot holds the unsaved dot and the close button, which shows on hover, focus and the active tab only (24px hit area).
 * Decision 83: the width is the content's (icon, title, close, insets) up to `TAB_MAX`, the title truncating (full name in the
 * tooltip); a short strip shrinks tabs evenly down to their floor (C2: the whole title, or `TAB_FLOOR` for a long one); what does not fit goes to "All tabs". The close place
 * is reserved, so hover and state changes never move anything; decision 90: in a short strip an inactive tab gives the place up
 * and its close button shows over the end of the title on hover and focus, still without a width change.
 */
export const Tab = memo(
  function Tab(props: TabProps) {
    const { tab, info, selected, tint } = props;
    const canClose = props.canClose ?? closable(tab);
    const name = info.name ?? info.label;
    const hasTrailing = canClose || info.status === "modified";
    const slot = !props.overlayClose || selected || info.status === "modified";
    const style: CSSProperties & { "--tab-tint"?: string } = { maxWidth: TAB_MAX, minWidth: props.minWidth ?? TAB_MIN };
    if (props.shift) style.transform = `translateX(${props.shift}px)`;
    if (tint !== undefined) style["--tab-tint"] = `var(--octo-session-tint-${tint})`;
    return (
      <div
        ref={holdTouch}
        data-tab-wrapper
        data-touch-menu=""
        role="none"
        data-no-drag
        data-pinned={canClose ? undefined : ""}
        data-focused-group={props.focusedGroup ? "" : undefined}
        data-dragging-self={props.dragging === "self-attached" || props.dragging === "self-detached" ? "" : undefined}
        data-session-tint={tint}
        onPointerDown={(e) => props.onPress(e, tab, info.label)}
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault();
        }}
        onAuxClick={(e) => {
          if (e.button === 1 && canClose) {
            e.preventDefault();
            props.onClose(tab);
          }
        }}
        onDoubleClick={() => props.onMaximise(tab)}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onMenu(tab, e.clientX, e.clientY);
        }}
        style={style}
        className={cn(
          "group/tab relative flex h-ctl-sm w-max shrink items-center rounded-sm press-row touch:h-ctl-md",
          selected
            ? props.focusedGroup
              ? "bg-tab-active text-fg shadow-tab"
              : "bg-tab-active/70 text-fg-2 hover:bg-tab-active hover:text-fg"
            : "text-fg-3 hover:bg-hover hover:text-fg-2",
          // Neighbours slide out of the way (`--motion-base`); the dragged tab follows the pointer.
          props.dragging === "other" && "motion-safe:transition-transform motion-safe:duration-base motion-safe:ease-out-quint",
          props.dragging === "self-attached" && "z-10 bg-tab-active text-fg shadow-pop",
          props.dragging === "self-detached" && "opacity-40",
        )}
      >
        <button
          type="button"
          role="tab"
          id={`${domId(tab)}-tab`}
          data-tab-id={tab}
          data-label={name}
          data-tab-fade-close={!slot && canClose ? "" : undefined}
          aria-selected={selected}
          aria-controls={`${domId(tab)}-panel`}
          // 11a: the close button is out of the tablist's a11y (aria-hidden): the keyboard's way is Ctrl/Cmd+W on the tab.
          aria-keyshortcuts={canClose ? "Control+W Meta+W" : undefined}
          tabIndex={selected ? 0 : -1}
          title={info.title}
          aria-description={commentsDescription(info.comments)}
          onClick={() => props.onActivate(tab)}
          onKeyDown={(e) => props.onKeyDown(e, tab)}
          className={cn(
            "flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1.5 text-sm focus-visible:shadow-none focus-visible:outline-none",
            hasTrailing && slot && "pr-1",
            !slot && canClose && "group-focus-within/tab:tab-close-fade group-hover/tab:tab-close-fade touch:tab-close-fade",
          )}
        >
          <span aria-hidden className="grid size-4 shrink-0 place-items-center">
            {(info.avatar && renderBotAvatar({ ...info.avatar, size: 15 })) ||
              (info.glyph ? <StateGlyph state={info.glyph} /> : <Glyph icon={info.icon} size={14} />)}
          </span>
          {/* Polish step 2 (F3): the active tab's title is medium weight. The `::after` holds the same text in that weight, invisible
            and 0px tall, so every tab is always as wide as its medium-weight title: selecting a tab never changes a width (83). */}
          <span
            data-tab-label
            data-bold={info.detail ? `${info.label} / ${info.detail}` : info.label}
            aria-hidden={info.name ? true : undefined}
            className="flex min-w-0 flex-col overflow-hidden after:invisible after:h-0 after:font-medium after:whitespace-nowrap after:content-[attr(data-bold)]"
          >
            <span className={cn("min-w-0 truncate", selected && "font-medium")}>
              {info.label}
              {info.detail && <span className={cn("font-normal", selected ? "text-fg-2" : "text-fg-3")}> / {info.detail}</span>}
            </span>
          </span>
          {info.name && <span className="sr-only">{info.name}</span>}
          {info.comments > 0 && <CommentCount count={info.comments} />}
          {info.status === "modified" && <span className="sr-only"> (unsaved)</span>}
          {info.status === "running" && <span className="sr-only"> (working)</span>}
          {info.glyph === "failed" && <span className="sr-only"> (failed)</span>}
          {info.glyph === "needs" && <span className="sr-only"> (needs you)</span>}
        </button>
        {hasTrailing && (
          <span role="none" className={cn("relative grid shrink-0 place-items-center", slot ? "mr-1.5 size-4" : "absolute top-0 right-0 h-full w-0")}>
            {info.status === "modified" && (
              <span
                aria-hidden
                data-testid="modified-dot"
                className={cn("size-1.5 rounded-full bg-fg-2", canClose && "group-focus-within/tab:invisible group-hover/tab:invisible")}
              />
            )}
            {canClose && (
              <IconButton
                icon={X}
                size="xs"
                tabIndex={-1}
                aria-hidden="true"
                data-tab-close=""
                label={`Close ${name}`}
                data-shortcut={`${MOD}W`}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={() => props.onClose(tab)}
                className={cn(
                  // A 24px hit area with uniform 2px inset and concentric 4px radius (`rounded-xs`) inside the 28px/6px tab.
                  "rounded-xs",
                  slot ? "absolute -inset-1" : "absolute top-1/2 right-0.5 -translate-y-1/2",
                  selected && info.status !== "modified"
                    ? ""
                    : "pointer-events-none opacity-0 transition-opacity duration-fast group-focus-within/tab:pointer-events-auto group-focus-within/tab:opacity-100 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 touch:pointer-events-auto touch:opacity-100",
                )}
              />
            )}
          </span>
        )}
      </div>
    );
  },
  (prev, next) =>
    prev.tab === next.tab &&
    prev.selected === next.selected &&
    prev.focusedGroup === next.focusedGroup &&
    prev.shift === next.shift &&
    prev.overlayClose === next.overlayClose &&
    prev.minWidth === next.minWidth &&
    prev.canClose === next.canClose &&
    prev.tint === next.tint &&
    prev.dragging === next.dragging &&
    prev.onPress === next.onPress &&
    prev.onActivate === next.onActivate &&
    prev.onClose === next.onClose &&
    prev.onMaximise === next.onMaximise &&
    prev.onMenu === next.onMenu &&
    prev.onKeyDown === next.onKeyDown &&
    sameTabInfo(prev.info, next.info),
);

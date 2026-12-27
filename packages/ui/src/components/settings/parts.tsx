import { CircleHelp, type LucideIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Button } from "../primitives/Button";
import { ListFrame } from "../primitives/Card";
import { LeadingTile } from "../primitives/LeadingTile";
import { IconButton } from "../primitives/IconButton";
import { Notice } from "../primitives/Notice";
import { SectionHeader } from "../primitives/SectionHeader";
import { Spinner } from "../primitives/Status";
import type { SaveState } from "./useSave";

/** Widths of the control of a settings row (layout only); under the settings breakpoint the control fills the row. */
export const CONTROL_W = {
  sm: "w-32 max-settings:w-full",
  md: "w-48 max-settings:w-full",
  lg: "w-64 max-settings:w-full",
} as const;

/** S2: every select in a settings row is this one width (the model names need it; a short list reads the same), and every row control is 28px tall (`size="sm"`; a switch 24). */
export const SELECT_W = CONTROL_W.lg;

/** Under the settings breakpoint a segmented control fills the row with balanced segments (`equal` for 2–3 short labels, `auto` when one label is much wider). */
export const SEGMENTED_W = {
  equal: "max-settings:w-full max-settings:[&>button]:flex-1",
  auto: "max-settings:w-full max-settings:[&>button]:flex-auto",
} as const;

/**
 * Polish trial T5 (widths by meaning): the one cap for the fields of a `FieldRow` inside a settings pane (the provider's
 * preferred model and roles): columns of at most 16rem, the same 256px as `CONTROL_W.lg`, so a select is as wide as its
 * content needs, never the page, and a one-field row lines up with the first column of a three-field row. Set on the pane
 * that holds the rows (an `@container`); below the container's `md` width the fields stack and fill the row (`FieldRow`).
 */
export const CONTROL_CAP = "@md:[&_[data-field-row]]:grid-cols-[repeat(3,minmax(0,16rem))]";

/** @deprecated Prefer rows without a leading slot (S1): no empty tile gutter on add/header rows. */
export const LEADING_SPACER = <span aria-hidden className="block size-8 shrink-0" />;

/** U1/S9: scope text at the right of a group caption (muted, not uppercase). */
export function SectionScopeMeta({ children }: { children: ReactNode }) {
  return <span className="shrink-0 text-xs text-fg-3 tabular-nums">{children}</span>;
}

/**
 * Decision 59 anatomy on the library, composed by polish step 6a (S1): a group is a caption (meta) over one surface
 * (`ListFrame`) that holds its rows, and an optional meta note under it. Caption, row labels and the note share one left edge
 * (`settings-inset`, the rows' own padding), the same edge as the page title. Below the settings breakpoint (760px) a row's
 * control goes under its text.
 */
export function SettingsGroup(props: {
  /** The caption; leave it out when the page title already names the only group (Remote access), and give `name` instead. */
  label?: ReactNode;
  /** The group's accessible name when it has no caption. */
  name?: string;
  children: ReactNode;
  id?: string | undefined;
  footer?: ReactNode;
  /** One meta line between the caption and the surface: what the group's rows are (Integrations). */
  description?: ReactNode;
  aside?: ReactNode;
  /**
   * U1 (polish 2026-12): who the group applies to, said at the right of its caption ("All projects", "This project",
   * "This device"), so a page with a project picker in its title row shows which groups follow the picker.
   */
  scope?: string;
  /**
   * A control line between the caption (and `description`) and the surface, on the rows' text edge. For a control that
   * belongs with the caption but does not fit its 20px line: Usage's period on a phone, where it is a row of 44px targets.
   */
  toolbar?: ReactNode;
  /** U3 (polish 2026-12): a `Notice` about the group's rows (Models: the models that can't run), under the surface and over the footer; it carries its own inset. */
  notice?: ReactNode;
}) {
  const labelId = useId();
  const captioned = props.label !== undefined;
  const aside = props.scope ? (
    <>
      {props.aside}
      <SectionScopeMeta>{props.scope}</SectionScopeMeta>
    </>
  ) : (
    props.aside
  );
  return (
    <section
      {...(captioned ? { "aria-labelledby": labelId } : props.name ? { "aria-label": props.name } : {})}
      id={props.id}
      className="flex scroll-mt-6 flex-col gap-1"
    >
      {/* The side columns' caption rule on the page: a 20px line, 4px over its surface, on the rows' text edge. */}
      {captioned && (
        <SectionHeader id={labelId} aside={aside} line="tight" className="px-settings-inset">
          {props.label}
        </SectionHeader>
      )}
      {/* The rows' reading measure (SettingsRow's 56ch) plus the inset on both sides. */}
      {props.description && <p className="max-w-[59ch] px-settings-inset pb-1 text-xs text-pretty text-fg-3">{props.description}</p>}
      {props.toolbar && <div className="px-settings-inset pb-1">{props.toolbar}</div>}
      <ListFrame>{props.children}</ListFrame>
      {props.notice && <div className="pt-1 empty:hidden">{props.notice}</div>}
      {props.footer && <div className="max-w-[59ch] px-settings-inset pt-1 text-xs text-pretty text-fg-3">{props.footer}</div>}
    </section>
  );
}

/**
 * S2: one anatomy for every settings row. The label (content, 14px) and one explanation line under it (meta, 12px `fg-3`) on
 * the left; the control at the right, vertically centred in the row, its right edge the row's edge; the save status
 * ("Saving…", "Saved", a restart, an error) in the control line just left of the control, so a save never changes the row's
 * height. 60px for a label and one explanation line; a row with no explanation keeps 60 and centres its one line.
 */
export function SettingsRow(props: {
  title: ReactNode;
  description?: ReactNode;
  /** The one control. */
  control?: ReactNode;
  /** `SaveStatus` or persistent status pill: shown in the control line, left of the control. */
  status?: ReactNode;
  /**
   * How `status` orders relative to `control` when stacked under the settings breakpoint (760px):
   * `"after"` (default) moves transient `SaveStatus` after `control`; `"before"` keeps persistent pills left of `control` and right-aligns `control`.
   */
  statusOrder?: "after" | "before";
  /** Keep compact controls (such as `Switch`) on the title line under the settings breakpoint (General-style). */
  inlineControl?: boolean;
  /**
   * S1: identity rows (bots, providers, commands, mods, integrations): a three-column grid with the tile centred in the row
   * (top-aligned to the title under the settings breakpoint), truncated subline, and trailing actions centred on the same line, that never wrap to a third line under the settings breakpoint.
   */
  actionRow?: boolean;
  /** S1/S2: the row opens something; the title block is a button (controls keep their own hit targets). */
  onActivate?: () => void;
  activateLabel?: string;
  /** S2: hide the explanation under the settings breakpoint (add rows). */
  hideDescriptionOnNarrow?: boolean;
  /** S3: under the settings breakpoint draw an `actionRow`'s `status` on the title line instead of beside the control. */
  statusOnTitle?: boolean;
  /** A long explanation behind a "?" (decision 59). */
  help?: string | undefined;
  /** The `id` of the control, so the title is its label. */
  htmlFor?: string | undefined;
  /** Anchor for search results (`#row-<id>`). */
  rowId?: string;
  leading?: ReactNode;
  /** Vertical alignment of the right-side control: vertically centred in the row by default, or centred on the title row (`"start"`). */
  align?: "center" | "start";
  className?: string;
}) {
  if (props.actionRow) return <ActionSettingsRow {...props} />;
  return <ClassicSettingsRow {...props} />;
}

function titleBlock(props: { title: ReactNode; htmlFor?: string | undefined; help?: string | undefined; truncate?: boolean }) {
  const cls = cn("min-w-0 text-base/5 text-fg", props.truncate ? "truncate" : "break-words");
  return (
    <div className="flex min-h-5 min-w-0 items-center gap-1.5">
      {props.htmlFor ? (
        <label htmlFor={props.htmlFor} data-settings-label className={cls}>
          {props.title}
        </label>
      ) : (
        <span data-settings-label className={cls}>
          {props.title}
        </span>
      )}
      {props.help && <IconButton icon={CircleHelp} label="More about this setting" size="xs" title={props.help} className="-my-0.5 shrink-0" />}
    </div>
  );
}

/** S1: flex on desktop; a three-column grid under the settings breakpoint so actions never wrap to a third line. */
function ActionSettingsRow(props: {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  status?: ReactNode;
  statusOrder?: "after" | "before";
  onActivate?: () => void;
  activateLabel?: string;
  hideDescriptionOnNarrow?: boolean;
  statusOnTitle?: boolean;
  help?: string | undefined;
  htmlFor?: string | undefined;
  rowId?: string;
  leading?: ReactNode;
  className?: string;
}) {
  const one = props.description === undefined || props.description === null || props.description === "";
  const hasLeading = props.leading !== undefined && props.leading !== null && props.leading !== false;
  const titleStatus = props.statusOnTitle ? props.status : null;
  const trailStatus = !props.statusOnTitle ? props.status : null;
  const titleInner = titleBlock({ title: props.title, htmlFor: props.onActivate ? undefined : props.htmlFor, help: props.help, truncate: true });
  const body = (
    <>
      <div className="flex min-w-0 items-center gap-2">
        {props.onActivate ? (
          <button
            type="button"
            className="min-w-0 flex-1 rounded-xs text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
            onClick={props.onActivate}
            aria-label={props.activateLabel}
          >
            {titleInner}
          </button>
        ) : (
          <div className="min-w-0 flex-1">{titleInner}</div>
        )}
        {titleStatus && <span className="flex shrink-0 items-center empty:hidden settings:hidden">{titleStatus}</span>}
      </div>
      {!one && (
        <div
          className={cn(
            "max-w-[56ch] text-xs text-fg-3 tabular-nums",
            props.hideDescriptionOnNarrow ? "max-settings:hidden" : "truncate max-settings:line-clamp-2 max-settings:leading-4 max-settings:whitespace-normal",
          )}
        >
          {props.description}
        </div>
      )}
    </>
  );
  return (
    <div
      id={props.rowId ? `row-${props.rowId}` : undefined}
      data-settings-row
      data-action-row
      className={cn(
        "flex min-h-settings-row scroll-mt-6 items-start gap-3 px-settings-inset py-3",
        "max-settings:grid max-settings:min-h-14 max-settings:gap-x-3 max-settings:gap-y-0.5 max-settings:py-2",
        hasLeading ? "max-settings:grid-cols-[auto_minmax(0,1fr)_auto]" : "max-settings:grid-cols-[minmax(0,1fr)_auto]",
        props.className,
      )}
    >
      {hasLeading && (
        <span className={cn("flex shrink-0 self-center max-settings:col-start-1 max-settings:row-span-2", !one && "max-settings:self-start")}>
          {props.leading}
        </span>
      )}
      {/* A one-line row (the add rows) centres its title on the tile. */}
      <div className={cn("min-w-0 flex-1", one && "self-center max-settings:row-span-2", hasLeading ? "max-settings:col-start-2" : "max-settings:col-start-1")}>
        {body}
      </div>
      {(props.control || props.status) && (
        <div
          data-settings-control
          className={cn(
            "flex shrink-0 flex-nowrap items-center justify-end gap-1.5 self-center max-settings:self-start",
            hasLeading ? "max-settings:col-start-3 max-settings:row-start-1" : "max-settings:col-start-2 max-settings:row-start-1",
          )}
        >
          {/* From the breakpoint up a title-line status sits here, on the row's middle line with the control. */}
          {titleStatus && <span className="flex shrink-0 items-center empty:hidden max-settings:hidden">{titleStatus}</span>}
          {props.statusOrder === "before" && trailStatus}
          {props.control}
          {props.statusOrder !== "before" && trailStatus}
        </div>
      )}
    </div>
  );
}

function ClassicSettingsRow(props: {
  title: ReactNode;
  description?: ReactNode;
  control?: ReactNode;
  status?: ReactNode;
  statusOrder?: "after" | "before";
  inlineControl?: boolean;
  help?: string | undefined;
  htmlFor?: string | undefined;
  rowId?: string;
  leading?: ReactNode;
  align?: "center" | "start";
  className?: string;
}) {
  const one = props.description === undefined || props.description === null || props.description === "";
  const titleAligned = props.align === "start" && !one;
  const persistentStatus = props.statusOrder === "before";
  const inline = props.inlineControl === true;
  return (
    <div
      id={props.rowId ? `row-${props.rowId}` : undefined}
      data-settings-row
      className={cn("flex min-h-settings-row scroll-mt-6 px-settings-inset py-3", titleAligned ? "items-start" : "items-center", props.className)}
    >
      <div
        className={cn(
          "flex min-w-0 flex-1",
          props.leading && "gap-3",
          one ? (inline ? "items-center" : "items-center max-settings:items-start") : "items-start",
        )}
      >
        {props.leading && <span className="flex shrink-0 self-center max-settings:self-start">{props.leading}</span>}
        <div
          className={cn(
            "flex min-w-0 flex-1 gap-4",
            inline
              ? "max-settings:flex-row max-settings:flex-nowrap max-settings:items-center max-settings:gap-3"
              : "max-settings:flex-col max-settings:items-stretch max-settings:gap-2",
            titleAligned ? "items-start" : "items-center",
          )}
        >
          <div className="min-w-0 flex-1">
            {titleBlock({ title: props.title, htmlFor: props.htmlFor, help: props.help })}
            {!one && <div className="max-w-[56ch] text-xs text-pretty break-words text-fg-3">{props.description}</div>}
          </div>
          {(props.control || props.status) && (
            <div
              data-settings-control
              className={cn(
                "flex min-h-ctl-sm shrink-0 items-center justify-end gap-3",
                inline ? "max-settings:shrink-0 max-settings:flex-nowrap" : "flex-wrap",
                !inline && persistentStatus
                  ? "max-settings:w-full max-settings:justify-between"
                  : !inline && "max-settings:flex-wrap max-settings:justify-start",
                titleAligned && "-my-1 max-settings:my-0",
              )}
            >
              {props.status && (
                <span
                  className={cn(
                    "flex min-w-0 items-center empty:hidden",
                    inline ? "max-settings:order-last" : !persistentStatus && "max-settings:order-last max-settings:basis-full",
                  )}
                >
                  {props.status}
                </span>
              )}
              {props.control}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** S2: one compact add row — + in the leading tile, label, no trailing button (tap the row). */
export function SettingsAddRow(props: {
  label: string;
  onClick(): void;
  icon: LucideIcon;
  className?: string;
  "data-add-bot"?: boolean;
  "data-add-skill"?: boolean;
}) {
  const Icon = props.icon;
  const marker = props["data-add-bot"] ? { "data-add-bot": true } : props["data-add-skill"] ? { "data-add-skill": true } : {};
  return (
    <div {...marker} className={props.className}>
      <SettingsRow
        actionRow
        onActivate={props.onClick}
        activateLabel={props.label}
        leading={
          <LeadingTile>
            <Icon className="size-5" aria-hidden />
          </LeadingTile>
        }
        title={props.label}
      />
    </div>
  );
}

/** A row that says why a load failed and how to go on: the one shape of "Couldn't load X" in Settings. */
export function LoadErrorRow(props: { what: string; message: string; hint: string; onRetry(): void }) {
  return (
    <SettingsRow
      title={
        <Notice tone="error" className="text-base">
          Couldn&apos;t load {props.what}
        </Notice>
      }
      description={`${props.message}. ${props.hint}`}
      control={
        <Button size="sm" onClick={props.onRetry}>
          Retry
        </Button>
      }
    />
  );
}

/**
 * What a row says after a change (decision 59: every change says "Saved"; a restart says so with a button). S2: one short
 * line that sits in the row's control line (or under a `FieldRow`), never a line that grows the row; an error keeps its
 * sentence and wraps inside 16rem.
 */
export function SaveStatus(props: { state: SaveState; restart?: boolean; onRestart?: (() => void) | undefined }) {
  const { state } = props;
  if (state.kind === "saving")
    return (
      <p role="status" className="flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-fg-3">
        <Spinner size="xs" /> Saving…
      </p>
    );
  if (state.kind === "error")
    return (
      <Notice tone="error" className="max-w-64">
        {state.message}
      </Notice>
    );
  if (props.restart)
    return (
      <Notice
        tone="warn"
        className="shrink-0 whitespace-nowrap"
        action={
          props.onRestart ? (
            <Button variant="link" size="xs" onClick={props.onRestart}>
              Restart now
            </Button>
          ) : undefined
        }
      >
        {props.onRestart ? "Saved · applies after a restart" : "Saved · quit and reopen the app to apply"}
      </Notice>
    );
  if (state.kind === "saved")
    return (
      <Notice tone="success" className="shrink-0 whitespace-nowrap">
        Saved
      </Notice>
    );
  return null;
}

/**
 * U3 (polish 2026-12): a chosen value that can't run right now (a model of a provider that isn't connected), said in the
 * row's status slot — warn glyph and a short text, the reason as its tooltip — so the select keeps the model's name.
 * With a save in flight the save status is shown next to it.
 */
export function UnavailableStatus(props: { reason: string; saved?: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span title={props.reason} className="shrink-0">
        <Notice tone="warn" className="whitespace-nowrap">
          Not available
        </Notice>
      </span>
      {props.saved}
    </span>
  );
}

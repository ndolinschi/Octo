import { CircleHelp } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Button } from "../primitives/Button";
import { ListFrame } from "../primitives/Card";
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

/**
 * S1 (polish 2026-12): one text edge per group. When some rows of a group have a `LeadingTile`, the others pass this as
 * `leading` so every label starts at the same x; a group with no tiles passes nothing.
 */
export const LEADING_SPACER = <span aria-hidden className="block size-8 shrink-0" />;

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
      <span className="shrink-0">{props.scope}</span>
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
  /** Keep compact controls (such as `Switch`) horizontally paired with the text under the settings breakpoint; any transient `status` wraps cleanly below. */
  inlineControl?: boolean;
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
  const one = props.description === undefined || props.description === null || props.description === "";
  const titleAligned = props.align === "start" && !one;
  const persistentStatus = props.statusOrder === "before";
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
          one ? (props.inlineControl ? "items-center" : "items-center max-settings:items-start") : "items-start",
        )}
      >
        {/* S1/I1 (polish 2026-12): the leading slot holds a 32px `LeadingTile` (or `LEADING_SPACER` in a group where other rows have one), centred on the text block. */}
        {props.leading && <span className="flex shrink-0 items-center self-center">{props.leading}</span>}
        <div
          className={cn(
            "flex min-w-0 flex-1 gap-4",
            props.inlineControl
              ? "max-settings:flex-wrap max-settings:gap-x-4 max-settings:gap-y-2"
              : "max-settings:flex-col max-settings:items-stretch max-settings:gap-2",
            titleAligned ? "items-start" : "items-center",
          )}
        >
          <div className="min-w-0 flex-1">
            <div className="flex min-h-5 min-w-0 items-center gap-1.5">
              {props.htmlFor ? (
                <label htmlFor={props.htmlFor} data-settings-label className="min-w-0 text-base/5 break-words text-fg">
                  {props.title}
                </label>
              ) : (
                <span data-settings-label className="min-w-0 text-base/5 break-words text-fg">
                  {props.title}
                </span>
              )}
              {props.help && <IconButton icon={CircleHelp} label="More about this setting" size="xs" title={props.help} className="-my-0.5" />}
            </div>
            {/* The row spans the 880 column; its explanation keeps a reading measure (~75 characters of 12px Inter) instead. */}
            {!one && <div className="max-w-[56ch] text-xs text-pretty break-words text-fg-3">{props.description}</div>}
          </div>
          {(props.control || props.status) && (
            <div
              data-settings-control
              className={cn(
                "flex min-h-ctl-sm shrink-0 flex-wrap items-center justify-end gap-3",
                props.inlineControl
                  ? "max-settings:contents"
                  : persistentStatus
                    ? "max-settings:w-full max-settings:justify-between"
                    : "max-settings:justify-start",
                titleAligned && "-my-1 max-settings:my-0",
              )}
            >
              {props.status && (
                <span
                  className={cn(
                    "flex min-w-0 items-center empty:hidden",
                    props.inlineControl ? "max-settings:order-last max-settings:basis-full" : !persistentStatus && "max-settings:order-last",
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

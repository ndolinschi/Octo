import { ChevronDown } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { useLatest } from "../../lib/hooks";
import { FIELD } from "../../lib/controls";
import { middleTruncate } from "../../lib/format";
import { canRun, chipLabel, chipParts } from "../../lib/providers/providers";
import { useProviders } from "../../lib/providers/useProviders";
import { parseAcp } from "../../lib/models";
import { useAppBridge } from "../../state/app";
import { Chip } from "../primitives/Chip";
import { Glyph } from "../primitives/Glyph";
import { Presence } from "../primitives/Presence";
import { StateGlyph } from "../primitives/StateGlyph";
import { readyLazy } from "../../lib/readyLazy";
import { registerWarm } from "../../lib/warm";
import type { ModelPickerProps } from "./modelPickerProps";

/** The chip's mark loads the same way (its SVG chunk after it): the box in the Suspense fallback holds its place, 14px, so nothing shifts when it arrives. */
const ProviderMark = lazy(() => import("../primitives/ProviderMark").then((m) => ({ default: m.ProviderMark })));

/**
 * The list is its own chunk (the chip is all the composer and the title bar need up front), warmed on idle and when the chip is
 * hovered, focused or pressed (`lib/warm`), so the first open renders at once (`readyLazy`).
 */
const panelPart = readyLazy(() => import("./ModelPickerPanel").then((m) => m.ModelPickerPanel));
const ModelPickerPanel = panelPart.Component;
registerWarm("model", panelPart.fetch);

/**
 * The one model control (decisions 53, 56, 58, 62): the composer's chip and the title bar's are this same component, reading
 * the same shared providers data, so they show the same words ("Claude Code · Opus", "Sonnet 5.5") and open the same list.
 * The list holds only what can run; providers that are not connected are one "Connect" row each.
 */
export function ModelPicker(props: ModelPickerProps) {
  const bridge = useAppBridge();
  const providers = useProviders(bridge);
  const [open, setOpen] = useState(false);
  const [served, setServed] = useState(props.openRequest?.n ?? 0);
  if (props.openRequest && props.openRequest.n !== served) {
    setServed(props.openRequest.n);
    setOpen(true);
  }
  const onOpenChangeRef = useLatest(props.onOpenChange);
  const reportedOpen = useRef(false);
  useEffect(() => {
    if (reportedOpen.current === open) return;
    reportedOpen.current = open;
    onOpenChangeRef.current?.(open);
  }, [open, onOpenChangeRef]);
  useEffect(
    () => () => {
      if (!reportedOpen.current) return;
      reportedOpen.current = false;
      onOpenChangeRef.current?.(false);
    },
    [onOpenChangeRef],
  );
  const button = useRef<HTMLButtonElement>(null);
  const list = providers.status === "ready" || providers.status === "error" ? providers.list : null;
  const label = props.children ?? chipLabel(props.value, list);
  const text = typeof label === "string" ? label : chipLabel(props.value, list);
  // Decision 53 d: a setting whose provider cannot run it now is said where it is used.
  const broken = props.warn === true || (list !== null && props.value !== "" && !canRun(list, props.value));
  const tip = props.warn !== true && broken ? "This model's provider is not connected. Open the list to connect it or choose another." : props.tip;
  const parts = props.short === true || typeof label !== "string" ? null : chipParts(text);
  const shown = props.short === true ? (chipParts(text)?.model ?? text) : text;
  const toned = broken && props.problemShown !== true;
  const variant = props.variant ?? "chip";
  const side = props.side ?? "top";
  const ref = parseAcp(props.value);
  const panel = (
    <Presence show={open}>
      {open && (
        <Suspense fallback={null}>
          <ModelPickerPanel {...props} anchor={button} side={side} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </Presence>
  );

  if (variant === "field")
    return (
      <>
        <button
          ref={button}
          type="button"
          aria-label={`${props.label}: ${text}`}
          title={tip ?? `${props.label}: ${props.value}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={props.disabled}
          data-model-picker
          data-warm="model"
          onClick={() => setOpen(!open)}
          className={cn(
            FIELD,
            "flex h-ctl-md w-full min-w-0 press items-center gap-1.5 px-3 text-left whitespace-nowrap hover:bg-hover disabled:pointer-events-none disabled:text-fg-3 touch:h-ctl-lg",
            open && "border-fg bg-active",
            toned && "text-warn",
            props.className,
          )}
        >
          <span className="min-w-0 truncate">{middleTruncate(text, 40)}</span>
          <Glyph icon={ChevronDown} size={14} className="ml-auto shrink-0 text-fg-3" />
        </button>
        {panel}
      </>
    );

  return (
    <>
      <Chip
        ref={button}
        lead={
          // A model that cannot run says so by shape and name too, not by the amber colour alone: the circled "!" of the
          // "needs you" glyph (the same shape as lucide's CircleAlert, already in the entry chunk; the icon was over budget).
          toned ? (
            <StateGlyph state="needs" size={14} />
          ) : (
            <Suspense fallback={<span className="size-3.5 shrink-0" />}>
              <ProviderMark id={ref ? ref.id : props.value} label={text} size={14} />
            </Suspense>
          )
        }
        name={props.label}
        label={shown}
        parts={parts}
        bare={props.bare ?? false}
        open={open}
        disabled={props.disabled ?? false}
        warn={toned}
        aria-label={`${props.label}: ${shown}${toned ? ", provider not connected" : ""}`}
        aria-haspopup="dialog"
        data-model-picker
        data-warm="model"
        onClick={() => setOpen(!open)}
        tip={tip ?? `${props.label}: ${text}`}
        className={cn("max-w-72", props.className)}
      />
      {panel}
    </>
  );
}

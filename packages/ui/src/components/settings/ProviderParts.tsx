import type { ReactNode } from "react";
import { stateText, type Tone } from "../../lib/providers";
import { modelName } from "../../lib/models";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button } from "../primitives/Button";
import { IconButton } from "../primitives/IconButton";
import type { Provider } from "@octo/agent-client";
import { SectionHeader } from "../primitives/SectionHeader";
import { ToneDot } from "../shared/providers/ProviderRows";

/**
 * The caption of one group of a provider's detail (decision 89 d). Polish step 6a, S3/S5: a group caption is meta (12px
 * `fg-3`), as on every settings page, not bold body text; `aside` is a quiet button at the caption's right.
 */
export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <SectionHeader as="h3" aside={aside} line="tight">
      {children}
    </SectionHeader>
  );
}

/** Neutral pill carrying the semantic state dot and status text (decision 81: tone on dot only, no coloured frame). */
export function ProviderStatusPill({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span className="inline-flex h-ctl-xs shrink-0 items-center gap-2 rounded-full bg-seg-track px-3 text-xs text-fg-2">
      <ToneDot tone={tone} />
      <span>{label}</span>
    </span>
  );
}

/** The class a row with a `RowToggle` adds: the containing block of the stretched hit area, and the hover tint of a pressable row. */
export const TOGGLE_ROW = "relative hover:bg-hover";

/**
 * U8 (polish 2026-12): the trailing chevron of a foldable settings row (a provider, "N more providers", the Octo router) in
 * place of the old "› Show" text button. It is the row's one button and keeps the accessible name (`Show X` / `Hide X`); a
 * stretched pseudo-element makes the whole row its hit area (the row passes `TOGGLE_ROW`), so a click anywhere toggles it.
 * `static!` keeps the stretch on the row under touch, where `touch-hit` would make the button the containing block.
 */
export function RowToggle(props: { open: boolean; label: string; controls?: string | undefined; onToggle(): void }) {
  return (
    <IconButton
      icon={props.open ? ChevronDown : ChevronRight}
      label={`${props.open ? "Hide" : "Show"} ${props.label}`}
      aria-expanded={props.open}
      aria-controls={props.controls}
      onClick={props.onToggle}
      // The press scale would make the button the containing block while held, and the release would miss the row.
      className="static! -mr-1.5 before:absolute before:inset-0 before:content-[''] active:scale-none!"
    />
  );
}

/**
 * G14: the router's detail had only "Billing" to say. What the provider list does know about it: its state in a sentence, the
 * models it lists, where its settings are (the Router group below), and "Check again" (reads the provider list anew).
 */
export function RouterFacts(props: { provider: Provider; checking: boolean; onCheck(): void; onSettings?: (() => void) | undefined }) {
  const p = props.provider;
  const n = p.models.length;
  const models =
    n > 0 ? `${n} ${n === 1 ? "model" : "models"} listed${p.default_model ? `; ${modelName(p.default_model)} when none is named` : ""}.` : "No models listed.";
  return (
    <section className="flex flex-col gap-1">
      <SectionTitle
        aside={
          <Button variant="quiet" size="xs" aria-busy={props.checking} onClick={() => !props.checking && props.onCheck()} className="-mr-2">
            {props.checking ? "Checking…" : "Check again"}
          </Button>
        }
      >
        Status
      </SectionTitle>
      <p className="text-sm text-fg-2">{p.state === "ready" ? "Ready: Octo sends model requests through the router." : `${stateText(p.state)}.`}</p>
      <p className="text-sm text-fg-2">{models}</p>
      <p className="text-sm text-fg-2">
        Turn it on and set its key under Router, below.
        {props.onSettings && (
          <Button variant="link" size="sm" className="ml-1" onClick={props.onSettings}>
            Router settings
          </Button>
        )}
      </p>
    </section>
  );
}

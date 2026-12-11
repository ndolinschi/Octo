import type { ProviderList } from "@octo/agent-client";
import { canRun, chipLabel } from "../../lib/providers";
import type { SelectOption } from "../primitives/Select";

/** U3 (polish 2026-12): the tooltip of a model row's "Not available" status. */
export const UNAVAILABLE_REASON = "This model can't run with the providers connected now. Connect its provider, or choose another model.";

/**
 * U3 (polish 2026-12): `modelOptions` names a chosen model that can't run "… (not available)", which truncates in a 256px
 * select. The row says it in its status slot instead (`UnavailableStatus`), so the option keeps only the model's name.
 */
export function withAvailability(list: ProviderList, options: readonly SelectOption[], value: string): { options: SelectOption[]; unavailable: boolean } {
  const unavailable = value !== "" && !canRun(list, value);
  return {
    unavailable,
    options: options.map((o) => (unavailable && o.value === value ? { ...o, label: chipLabel(value, list) } : o)),
  };
}

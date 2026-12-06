import { useState } from "react";
import { CONTROL_SIZES } from "../../../lib/controls";
import { Checkbox } from "../Checkbox";
import { ChoiceGroup } from "../ChoiceGroup";
import { Field } from "../Field";
import { KeyHint } from "../KeyHint";
import { SearchField } from "../SearchField";
import { Segmented } from "../Segmented";
import { Select } from "../Select";
import { Switch } from "../Switch";
import { TextArea, TextField } from "../TextField";
import { Section, Variants, W } from "./parts";

const OPTIONS = [
  { value: "fast", label: "Fast", description: "Haiku-class, cheap" },
  { value: "balanced", label: "Balanced" },
  { value: "deep", label: "Deep" },
  { value: "off", label: "Off", disabled: true },
];

const REGIONS = ["eu-west", "us-east", "ap-south"].map((id) => ({ id, label: id }));
const REVIEW_CHOICES = [
  { id: "approved", label: "Approved — proceed to the implementation plan" },
  { id: "changes", label: "Changes needed (I'll describe them)" },
];

export function FieldsSection() {
  const [checked, setChecked] = useState(true);
  const [on, setOn] = useState(true);
  const [pick, setPick] = useState("balanced");
  const [q, setQ] = useState("");
  const [q2, setQ2] = useState("memory");
  const [seg, setSeg] = useState("us-east");
  const [none, setNone] = useState("");
  const [choice, setChoice] = useState("approved");
  return (
    <Section id="fields" title="Fields" note="One focus indicator for every field: the border turns fg and the shadow ring is off. Click into each to see it.">
      <Variants label="TextField sizes (framed), invalid, disabled, leading sign, bare">
        {CONTROL_SIZES.map((s) => (
          <W key={s} w="w-36">
            <TextField size={s} placeholder={`size ${s}`} aria-label={`size ${s}`} />
          </W>
        ))}
        <W w="w-36">
          <TextField aria-label="invalid" aria-invalid defaultValue="bad value" />
        </W>
        <W w="w-36">
          <TextField aria-label="disabled" disabled placeholder="disabled" />
        </W>
        <W w="w-36">
          <TextField leading="$" inputMode="decimal" aria-label="with a leading sign" placeholder="Set budget" />
        </W>
        <span className="rounded-md border border-line px-2">
          <TextField variant="bare" aria-label="bare" placeholder="bare in a frame" className="w-36" />
        </span>
      </Variants>
      <Variants label="Field + TextArea">
        <Field label="Name" hint="Shown in the sidebar." className="w-64">
          <TextField placeholder="My project" />
        </Field>
        <Field label="Notes" optional error="Too long." className="w-64">
          <TextArea rows={2} aria-invalid defaultValue="Some text" />
        </Field>
      </Variants>
      <Variants label="SearchField: bordered (sizes), with shortcut, with text and clear, header, bare">
        <SearchField value={q} onChange={setQ} label="Search" size="sm" className="w-48" />
        <SearchField value={q} onChange={setQ} label="Search" className="w-48" shortcut={<KeyHint>/</KeyHint>} />
        <SearchField value={q2} onChange={setQ2} label="Search" size="lg" className="w-48" />
        <SearchField value={q} onChange={setQ} label="Filter" variant="header" className="w-64 rounded-md border border-line" />
        <SearchField value={q} onChange={setQ} label="Ask a side question" variant="bare" className="w-48" />
      </Variants>
      <Variants label="Select (menu-based): sizes, bottom-opening, top-opening, placeholder, invalid, disabled">
        <W>
          <Select value={pick} onChange={setPick} options={OPTIONS} label="Tier" size="sm" />
        </W>
        <W>
          <Select value={pick} onChange={setPick} options={OPTIONS} label="Tier" />
        </W>
        <W>
          <Select value={pick} onChange={setPick} options={OPTIONS} label="Tier (opens up)" side="top" />
        </W>
        <W>
          <Select value="" onChange={setPick} options={OPTIONS} label="Tier" placeholder="Choose…" />
        </W>
        <W>
          <Select value={pick} onChange={setPick} options={OPTIONS} label="Tier" invalid />
        </W>
        <W>
          <Select value={pick} onChange={setPick} options={OPTIONS} label="Tier" disabled />
        </W>
      </Variants>
      <Variants label="Segmented (C4: a recessed track; sm 28px and xs 24px): chosen, xs, disabled, nothing chosen yet, in a card">
        <Segmented<string> label="Region" options={REGIONS} value={seg} onChange={setSeg} />
        <Segmented<string> size="xs" label="Region compact" options={REGIONS} value={seg} onChange={setSeg} />
        <Segmented<string> size="xs" disabled label="Region disabled" options={REGIONS} value={seg} onChange={setSeg} />
        <Segmented<string> label="Region, none chosen" options={REGIONS} value={none} onChange={setNone} />
        <span className="octo-in-card rounded-md bg-raised p-card shadow-card">
          <Segmented<string> label="Region in a card" options={REGIONS} value={seg} onChange={setSeg} />
        </span>
      </Variants>
      <Variants label="ChoiceGroup (stacked exclusive options for 2–4 descriptive choices)">
        <div className="w-full max-w-md">
          <ChoiceGroup label="Spec review" options={REVIEW_CHOICES} value={choice} onChange={setChoice} />
        </div>
      </Variants>
      <Variants label="Checkbox: off, on, indeterminate, description, disabled; Switch: on, off, disabled">
        <Checkbox checked={false} onChange={() => undefined} label="Off" />
        <Checkbox checked={checked} onChange={setChecked} label="On" />
        <Checkbox checked={false} indeterminate onChange={() => undefined} label="Some" />
        <Checkbox checked={checked} onChange={setChecked} label="With text" description="A dim explanation line." />
        <Checkbox checked disabled onChange={() => undefined} label="Disabled" />
        <Switch checked={on} onChange={setOn} label="On" />
        <Switch checked={!on} onChange={() => setOn(!on)} label="Off" />
        <Switch checked disabled onChange={() => undefined} label="Disabled" />
      </Variants>
    </Section>
  );
}

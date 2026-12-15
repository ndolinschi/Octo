import { SETTING_IDS } from "@octo/agent-client";
import { useState } from "react";
import { OPENCODE_GO_URL, OPENCODE_SDK_OPTIONS, OPENCODE_ZEN_URL, openCodeUrlPreset, type OpenCodeSdkMode, type OpenCodeUrlPreset } from "../../lib/providers";
import { Segmented } from "../primitives/Segmented";
import { TextField } from "../primitives/TextField";
import { useHarnessSettings } from "./harnessSettings";
import { useSettingsActions } from "./pageContext";
import { CONTROL_W, SaveStatus } from "./parts";
import { SectionTitle } from "./ProviderParts";
import { useSave } from "./useSave";

const URL_OPTIONS: readonly { id: OpenCodeUrlPreset; label: string; title?: string }[] = [
  { id: "zen", label: "OpenCode Zen", title: OPENCODE_ZEN_URL },
  { id: "go", label: "OpenCode Go", title: OPENCODE_GO_URL },
  { id: "custom", label: "Custom" },
];

/**
 * OpenCode API gateway controls (OPENCODE_BASE_URL + OPENCODE_SDK) rendered inside OpenCode API's provider detail.
 * Both apply immediately in `harness serve` (`applies: "now"`).
 */
export function OpenCodeConfig() {
  const harness = useHarnessSettings();
  if (harness.load.status !== "ready") return null;
  const urlSetting = harness.get(SETTING_IDS.opencodeBaseUrl);
  const sdkSetting = harness.get(SETTING_IDS.opencodeSdk);
  if (!urlSetting && !sdkSetting) return null;
  return (
    <div data-opencode-config className="flex flex-col gap-5 border-t border-line pt-4">
      {urlSetting && <EndpointSection />}
      {sdkSetting && <SdkSection />}
    </div>
  );
}

function EndpointSection() {
  const harness = useHarnessSettings();
  const { restart } = useSettingsActions();
  const [saved, run] = useSave();
  const id = SETTING_IDS.opencodeBaseUrl;
  const s = harness.get(id);
  const stored = typeof s?.value === "string" && s.value.trim() ? s.value.trim() : OPENCODE_ZEN_URL;
  const preset = openCodeUrlPreset(stored);
  const [customOpen, setCustomOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  if (!s) return null;

  const activePreset: OpenCodeUrlPreset = customOpen ? "custom" : preset;
  const showCustom = activePreset === "custom";
  const value = draft ?? stored;

  const choosePreset = (next: OpenCodeUrlPreset) => {
    if (!s.editable) return;
    if (next === "custom") {
      setCustomOpen(true);
      setDraft(stored);
      return;
    }
    setCustomOpen(false);
    setDraft(null);
    const target = next === "go" ? OPENCODE_GO_URL : OPENCODE_ZEN_URL;
    if (stored === target) return;
    void run(() => harness.save({ set: { [id]: target } }));
  };

  const commitCustom = () => {
    if (draft === null) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === stored) {
      setDraft(null);
      if (preset !== "custom") setCustomOpen(false);
      return;
    }
    void run(() => harness.save({ set: { [id]: trimmed } })).then((ok) => {
      if (ok) {
        setDraft(null);
        setCustomOpen(openCodeUrlPreset(trimmed) === "custom");
      }
    });
  };

  return (
    <section id="row-opencode-base-url" aria-label="Endpoint" className="flex flex-col gap-2">
      <SectionTitle aside={<SaveStatus state={saved} restart={harness.needsRestart(id)} onRestart={restart} />}>Endpoint</SectionTitle>
      <Segmented<OpenCodeUrlPreset>
        label="OpenCode endpoint"
        size="sm"
        options={URL_OPTIONS}
        value={activePreset}
        disabled={!s.editable}
        onChange={choosePreset}
      />
      {showCustom && (
        <div className={CONTROL_W.lg}>
          <TextField
            size="sm"
            aria-label="Custom OpenCode base URL"
            value={value}
            disabled={!s.editable}
            placeholder={OPENCODE_ZEN_URL}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitCustom}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitCustom();
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDraft(null);
                if (preset !== "custom") setCustomOpen(false);
              }
            }}
            className="font-mono"
          />
        </div>
      )}
      {!s.editable ? (
        <p className="text-xs text-fg-3">{s.note ?? `Set by the ${s.source}; change it there.`}</p>
      ) : (
        <p className="text-xs text-fg-3">
          {activePreset === "go"
            ? "Subscription API (opencode.ai/zen/go/v1)."
            : activePreset === "zen"
              ? "Pay-as-you-go API (opencode.ai/zen/v1)."
              : "Custom OpenAI/Anthropic-compatible base URL."}
        </p>
      )}
    </section>
  );
}

function SdkSection() {
  const harness = useHarnessSettings();
  const { restart } = useSettingsActions();
  const [saved, run] = useSave();
  const id = SETTING_IDS.opencodeSdk;
  const s = harness.get(id);
  if (!s) return null;
  const raw = typeof s.value === "string" ? s.value.trim().toLowerCase() : "auto";
  const value: OpenCodeSdkMode = raw === "anthropic" || raw === "openai" ? raw : "auto";
  return (
    <section id="row-opencode-sdk" aria-label="SDK transport" className="flex flex-col gap-2">
      <SectionTitle aside={<SaveStatus state={saved} restart={harness.needsRestart(id)} onRestart={restart} />}>SDK transport</SectionTitle>
      <Segmented<OpenCodeSdkMode>
        label="SDK transport"
        size="sm"
        options={OPENCODE_SDK_OPTIONS}
        value={value}
        disabled={!s.editable}
        onChange={(next) => {
          if (next === value || !s.editable) return;
          void run(() => harness.save({ set: { [id]: next } }));
        }}
      />
      {!s.editable ? (
        <p className="text-xs text-fg-3">{s.note ?? `Set by the ${s.source}; change it there.`}</p>
      ) : (
        <p className="text-xs text-fg-3">Auto routes Claude via Anthropic, GPT/Codex via OpenAI Responses, and others via Chat Completions.</p>
      )}
    </section>
  );
}

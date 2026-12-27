import type { ExtensionRecord, InputAnswer } from "@octo/agent-client";
import { Puzzle, SlidersHorizontal, Trash2, Upload } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import { errorMessage, structuredError } from "../../lib/format";
import { useLatest } from "../../lib/hooks";
import { Button } from "../primitives/Button";
import { Glyph } from "../primitives/Glyph";
import { LeadingTile } from "../primitives/LeadingTile";
import { Notice } from "../primitives/Notice";
import { Switch } from "../primitives/Switch";
import { TextArea } from "../primitives/TextField";
import { SchemaForm } from "../shared/SchemaForm";
import { useSchemaForm } from "../shared/useSchemaForm";
import { SaveStatus, SettingsRow } from "./parts";
import { buildPluginConfigPayload, preparePluginConfigForm, type PreparedPluginConfigForm } from "./pluginConfigForm";
import { useSave } from "./useSave";
import { usePluginFrontendError } from "../../state/pluginRuntimeBus";

export function PluginDropzone({
  installing,
  disabled,
  onPick,
  onArchive,
  status,
}: {
  installing: boolean;
  disabled: boolean;
  /** The result of the last install (a one-line `Notice`), in the row's status slot. */
  status?: ReactNode;
  onPick(): void;
  onArchive(file: File): void;
}) {
  const [dragging, setDragging] = useState(false);
  const dropRef = useRef<HTMLDivElement>(null);
  const onArchiveRef = useLatest(onArchive);
  const disabledRef = useLatest(disabled);

  useEffect(() => {
    const el = dropRef.current;
    if (!el) return;
    const onOver = (e: DragEvent) => {
      e.preventDefault();
      if (disabledRef.current) {
        setDragging(false);
        return;
      }
      setDragging(true);
    };
    const onLeave = (e: DragEvent) => {
      if (e.relatedTarget instanceof Node && el.contains(e.relatedTarget)) return;
      setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      setDragging(false);
      if (disabledRef.current) return;
      const first = e.dataTransfer?.files[0];
      if (first) onArchiveRef.current(first);
    };
    el.addEventListener("dragover", onOver);
    el.addEventListener("dragleave", onLeave);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener("dragover", onOver);
      el.removeEventListener("dragleave", onLeave);
      el.removeEventListener("drop", onDrop);
    };
  }, [disabledRef, onArchiveRef]);

  // S2 (polish 2026-12): the drop zone is the group's one row, not a dashed card inside the list's card: a settings row
  // (label, explanation, the button at the right edge) whose surface takes the drop tint and a dashed inset edge while a
  // file is dragged over it.
  return (
    <div
      ref={dropRef}
      data-plugin-dropzone
      className={cn(
        "rounded-xl border border-dashed border-line-strong bg-raised transition-colors duration-fast",
        dragging && !disabled && "border-drop-edge bg-drop",
      )}
    >
      <SettingsRow
        title="Drop a plugin .zip bundle here"
        description={
          <>
            Archives must include <code className="font-mono text-fg-2">plugin.json</code> (<code className="font-mono text-fg-2">octo.plugin/v1</code>) at the
            root.
          </>
        }
        status={status}
        control={
          <Button variant="secondary" size="sm" icon={Upload} loading={installing} disabled={disabled} onClick={onPick}>
            Install .zip
          </Button>
        }
      />
    </div>
  );
}

export type ConfigSession = {
  plugin: ExtensionRecord;
  config: Record<string, unknown>;
  schema?: Record<string, unknown> | undefined;
  revision: number;
};

function statusPresentation(record: ExtensionRecord, hasFrontendError: boolean): { label: string; toneClass: string; dotClass: string } {
  if (record.status === "error" || hasFrontendError || (record.validationErrors?.length ?? 0) > 0) {
    return { label: "Error", toneClass: "text-err", dotClass: "bg-err" };
  }
  switch (record.status) {
    case "active":
      return { label: "Active", toneClass: "text-ok", dotClass: "bg-ok" };
    case "disabled":
      return { label: "Disabled", toneClass: "text-fg-3", dotClass: "border border-fg-3" };
    default:
      return { label: "Installed", toneClass: "text-fg-2", dotClass: "bg-fg-3" };
  }
}

function canConfigure(record: ExtensionRecord): boolean {
  return Boolean(record.configSchema ?? record.manifest.backend?.configSchema) || Object.keys(record.config).length > 0;
}

function summarizeCapabilities(record: ExtensionRecord): string[] {
  const parts: string[] = [];
  const hooks = record.manifest.middlewareHooks ?? [];
  const slots = record.manifest.frontend?.slots ?? [];
  const panels = record.manifest.frontend?.panels ?? [];
  const events = record.manifest.subscribedEvents ?? [];
  const modes = record.manifest.modes ?? [];
  const tools = record.manifest.tools ?? [];
  if (hooks.length > 0) parts.push(`${hooks.length} ${hooks.length === 1 ? "hook" : "hooks"}`);
  if (slots.length > 0) parts.push(`${slots.length} ${slots.length === 1 ? "slot" : "slots"}`);
  if (panels.length > 0) parts.push(`${panels.length} ${panels.length === 1 ? "panel" : "panels"}`);
  if (events.length > 0) parts.push(`${events.length} ${events.length === 1 ? "event" : "events"}`);
  if (modes.length > 0) parts.push(`${modes.length} ${modes.length === 1 ? "mode" : "modes"}`);
  if (tools.length > 0) parts.push(`${tools.length} ${tools.length === 1 ? "tool" : "tools"}`);
  if (record.manifest.backend) parts.push(`Backend: ${record.manifest.backend.runtime}`);
  return parts;
}

function PluginSchemaConfigForm({
  plugin,
  prepared,
  disabled = false,
  onSave,
  onCancel,
}: {
  plugin: ExtensionRecord;
  prepared: Extract<PreparedPluginConfigForm, { ok: true }>;
  disabled?: boolean | undefined;
  onSave(next: Record<string, unknown>): Promise<void>;
  onCancel(): void;
}) {
  const formState = useSchemaForm({
    form: prepared.form,
    onSubmit: async (answer: InputAnswer) => {
      const payload = buildPluginConfigPayload(prepared, answer.values ?? {});
      await onSave(payload);
    },
  });
  const { attachForm, busy, error, submit } = formState;

  return (
    <form noValidate ref={attachForm} onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      <SchemaForm form={prepared.form} state={formState} idPrefix={`plugin-cfg-${plugin.id}`} />
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex items-center justify-end gap-2">
        <Button variant="quiet" size="sm" disabled={busy !== null} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="sm" loading={busy === "submit"} disabled={disabled || busy !== null}>
          Save configuration
        </Button>
      </div>
    </form>
  );
}

function PluginRawJsonConfigForm({
  initialConfig,
  disabled = false,
  onSave,
  onCancel,
}: {
  initialConfig: Record<string, unknown>;
  disabled?: boolean | undefined;
  onSave(next: Record<string, unknown>): Promise<void>;
  onCancel(): void;
}) {
  const textId = useId();
  const [text, setText] = useState(() => JSON.stringify(initialConfig, null, 2));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (disabled) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      setError(`Invalid JSON: ${errorMessage(err)}`);
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError("Configuration must be a JSON object.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave(parsed as Record<string, unknown>);
    } catch (err) {
      setError(structuredError(err)?.message ?? errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <label htmlFor={textId} className="text-sm text-fg-2">
          Configuration (JSON)
        </label>
        <TextArea
          id={textId}
          rows={6}
          value={text}
          disabled={disabled || busy}
          spellCheck={false}
          className="font-mono text-xs"
          onChange={(e) => setText(e.target.value)}
        />
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      <div className="flex items-center justify-end gap-2">
        <Button variant="quiet" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" loading={busy} disabled={disabled || busy} onClick={() => void submit()}>
          Save configuration
        </Button>
      </div>
    </div>
  );
}

export function PluginRow({
  record,
  disabled = false,
  configuring,
  configSession,
  onToggle,
  onOpenConfigure,
  onCloseConfigure,
  onSaveConfig,
  onRequestUninstall,
}: {
  record: ExtensionRecord;
  disabled?: boolean | undefined;
  configuring: boolean;
  configSession: ConfigSession | null;
  onToggle(record: ExtensionRecord, enabled: boolean): Promise<void>;
  onOpenConfigure(record: ExtensionRecord): Promise<void>;
  onCloseConfigure(): void;
  onSaveConfig(id: string, config: Record<string, unknown>): Promise<void>;
  onRequestUninstall(record: ExtensionRecord): void;
}) {
  const [saveState, runSave] = useSave();
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [configLoadError, setConfigLoadError] = useState<string | null>(null);
  const frontendError = usePluginFrontendError(record.id);
  const validationErrors = record.validationErrors ?? [];
  const status = statusPresentation(record, frontendError !== null);
  const summary = summarizeCapabilities(record);
  const busy = saveState.kind === "saving";

  const preparedForm = useMemo(() => {
    if (!configuring || configSession?.plugin.id !== record.id) return null;
    return preparePluginConfigForm(configSession.schema, configSession.config);
  }, [configuring, configSession, record.id]);

  const handleConfigureClick = async () => {
    if (configuring) {
      onCloseConfigure();
      return;
    }
    if (disabled) return;
    setLoadingConfig(true);
    setConfigLoadError(null);
    try {
      await onOpenConfigure(record);
    } catch (err) {
      setConfigLoadError(structuredError(err)?.message ?? errorMessage(err));
    } finally {
      setLoadingConfig(false);
    }
  };

  return (
    // S3/I4 (polish 2026-12): the settings row's padding and right edge; the puzzle glyph in a `LeadingTile` centred on the
    // row's text (grid row 1), and everything under the header (errors, the config form) on the text's edge (column 2).
    <div data-plugin-row={record.id} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 px-settings-inset py-3">
      <LeadingTile className="self-center">
        <Glyph icon={Puzzle} size={16} />
      </LeadingTile>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-1 basis-64 flex-col">
          <div className="flex min-h-5 flex-wrap items-center gap-2">
            <span className="text-base/5 text-fg">{record.name}</span>
            <span className="rounded-xs bg-raised px-1.5 font-mono text-xs leading-4 text-fg-2">{`v${record.version}`}</span>
            <span className={cn("inline-flex items-center gap-1.5 text-xs", status.toneClass)}>
              <span aria-hidden className={cn("size-1.5 rounded-full", status.dotClass)} />
              {status.label}
            </span>
          </div>

          <p className="font-mono text-xs break-all text-fg-3">
            {record.id}
            {record.author ? ` · ${record.author}` : ""}
          </p>

          {record.description && <p className="max-w-[56ch] text-xs text-pretty text-fg-3">{record.description}</p>}

          {/* S3: what the plugin adds and what it may do, as one quiet meta block: the counts, then the permissions as compact chips. */}
          {(summary.length > 0 || record.permissions.length > 0) && (
            <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-fg-3" aria-label="Permissions">
              {summary.length > 0 && <span className="mr-1">{summary.join(" · ")}</span>}
              {record.permissions.map((perm) => (
                <span key={perm} className="rounded-xs bg-hover px-1 font-mono leading-4">
                  {perm}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <SaveStatus state={saveState} />
          {canConfigure(record) && (
            <Button
              variant="secondary"
              size="sm"
              icon={SlidersHorizontal}
              pressed={configuring}
              loading={loadingConfig}
              disabled={disabled || busy || loadingConfig}
              onClick={() => void handleConfigureClick()}
            >
              Configure
            </Button>
          )}
          <Switch
            label={`Enable ${record.name}`}
            checked={record.enabled}
            disabled={disabled || busy}
            onChange={(next) => void runSave(() => onToggle(record, next))}
          />
          <Button variant="danger" size="sm" icon={Trash2} disabled={disabled || busy} onClick={() => onRequestUninstall(record)}>
            Uninstall
          </Button>
        </div>
      </div>

      <div className="col-start-2 flex min-w-0 flex-col gap-3 pt-3 empty:hidden">
        {validationErrors.length > 0 && (
          <div data-plugin-validation-errors={record.id}>
            <Notice tone="error" form="block" title="Permission validation failed">
              <ul className="list-disc pl-4">
                {validationErrors.map((err) => (
                  <li key={err}>{err}</li>
                ))}
              </ul>
            </Notice>
          </div>
        )}

        {record.lastError && !validationErrors.includes(record.lastError) && (
          <div>
            <Notice tone="error">{record.lastError}</Notice>
          </div>
        )}

        {frontendError && frontendError !== record.lastError && !validationErrors.includes(frontendError) && (
          <div data-plugin-frontend-error={record.id}>
            <Notice tone="error" form="block" title="Frontend activation failed">
              {frontendError}
            </Notice>
          </div>
        )}

        {configLoadError && (
          <div>
            <Notice tone="error">{configLoadError}</Notice>
          </div>
        )}

        {configuring && configSession?.plugin.id === record.id && (
          <div className="border-t border-line pt-4" data-plugin-config={record.id}>
            {preparedForm?.ok ? (
              <PluginSchemaConfigForm
                key={`${record.id}:${configSession.revision}`}
                plugin={record}
                prepared={preparedForm}
                disabled={disabled}
                onSave={(next) => onSaveConfig(record.id, next)}
                onCancel={onCloseConfigure}
              />
            ) : (
              <PluginRawJsonConfigForm
                key={`${record.id}:${configSession.revision}`}
                initialConfig={configSession.config}
                disabled={disabled}
                onSave={(next) => onSaveConfig(record.id, next)}
                onCancel={onCloseConfigure}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

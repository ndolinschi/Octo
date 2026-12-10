import type { LocalModRecord, ModeSpec, ModeToolPolicy, PluginModRecord } from "@octo/agent-client";
import { Download, Pencil, Plus, Puzzle, SlidersHorizontal, Sparkles, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, structuredError } from "../../lib/format";
import { DEFAULT_SESSION_MODES } from "../../lib/modes";
import { settingsHref } from "../../lib/route";
import { useApp } from "../../state/app";
import { publishPluginBusEvent, subscribePluginBusEvents } from "../../state/pluginRuntimeBus";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Glyph } from "../primitives/Glyph";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SkeletonList } from "../primitives/Skeleton";
import { ModEditorDialog } from "./ModEditorDialog";
import { LoadErrorRow, SettingsGroup, SettingsRow } from "./parts";

type LoadState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; local: LocalModRecord[]; plugin: PluginModRecord[] };

const BASE_LABELS: Record<string, string> = {
  default: "Ask before edits",
  accept_edits: "Accept edits",
  plan: "Plan",
  bypass: "Bypass",
};

export function summarizeToolPolicy(policy?: ModeToolPolicy): string[] {
  if (!policy) return [];
  const parts: string[] = [];
  if (policy.allow?.length) parts.push(`${policy.allow.length} allow`);
  if (policy.ask?.length) parts.push(`${policy.ask.length} ask`);
  if (policy.deny?.length) parts.push(`${policy.deny.length} deny`);
  const globs = [...new Set([...(policy.allow ?? []), ...(policy.ask ?? []), ...(policy.deny ?? [])].flatMap((e) => e.paths ?? []))];
  if (globs.length > 0) {
    const shown = globs.slice(0, 3).join(", ");
    parts.push(globs.length > 3 ? `${shown} +${globs.length - 3}` : shown);
  }
  return parts;
}

function notifyLocalModesUpdated(id: string, reason: string): void {
  publishPluginBusEvent({
    eventId: `ui-modes-${Date.now()}`,
    seq: 0,
    type: "modes.updated",
    source: "ui",
    timestamp: new Date().toISOString(),
    payload: { id, reason },
  });
}

function triggerZipDownload(data: ArrayBuffer, filename: string, type: string): void {
  const blob = new Blob([data], { type: type || "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Settings -> Modes (`#/settings/modes`):
 * Built-in mode reference, local Mods CRUD (same schema as plugin manifest `modes[]`) with `.zip` export,
 * and read-only overview of Mods contributed by installed plugins.
 */
export function ModesSection() {
  const { bridge, health, retry: appRetry } = useApp();
  const modesApi = bridge.modes;
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [editor, setEditor] = useState<{ mode: "create" } | { mode: "edit"; mod: LocalModRecord } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<LocalModRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const reqRef = useRef(0);

  const fetchModes = useCallback(
    async (silent = false) => {
      if (!modesApi || health !== "online") return;
      const req = ++reqRef.current;
      if (!silent) setLoad((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
      try {
        const res = await modesApi.list();
        if (req !== reqRef.current) return;
        setLoad({ status: "ready", local: res.modes, plugin: res.pluginModes });
      } catch (err) {
        if (req !== reqRef.current) return;
        setLoad({ status: "error", message: structuredError(err)?.message ?? errorMessage(err).replace(/\.$/, "") });
      }
    },
    [modesApi, health],
  );

  useEffect(() => {
    if (!modesApi || health !== "online") return;
    let alive = true;
    const req = ++reqRef.current;
    void modesApi
      .list()
      .then((res) => {
        if (alive && req === reqRef.current) setLoad({ status: "ready", local: res.modes, plugin: res.pluginModes });
      })
      .catch((err: unknown) => {
        if (alive && req === reqRef.current) {
          setLoad({ status: "error", message: structuredError(err)?.message ?? errorMessage(err).replace(/\.$/, "") });
        }
      });
    const unsub = subscribePluginBusEvents((env) => {
      if (alive && ((env.type === "modes.updated" && env.source !== "ui") || env.type.startsWith("plugin."))) {
        void fetchModes(true);
      }
    });
    return () => {
      alive = false;
      reqRef.current += 1;
      unsub();
    };
  }, [modesApi, health, attempt, fetchModes]);

  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    if (health === "offline") appRetry();
    else setAttempt((n) => n + 1);
  }, [health, appRetry]);

  const saveMod = async (spec: ModeSpec) => {
    if (!modesApi) return;
    setActionNotice(null);
    const isEdit = editor?.mode === "edit";
    const saved = isEdit ? await modesApi.update(editor.mod.id, spec) : await modesApi.create(spec);
    setLoad((prev) => {
      if (prev.status !== "ready") return { status: "ready", local: [saved], plugin: [] };
      const exists = prev.local.some((m) => m.id === saved.id);
      const local = exists ? prev.local.map((m) => (m.id === saved.id ? saved : m)) : [...prev.local, saved];
      return { ...prev, local };
    });
    notifyLocalModesUpdated(saved.id, isEdit ? "updated" : "created");
    setEditor(null);
    setActionNotice({ tone: "success", text: `${isEdit ? "Saved" : "Created"} mod "${saved.name}".` });
  };

  const runDelete = async (mod: LocalModRecord) => {
    if (!modesApi) return;
    setDeleting(true);
    setActionNotice(null);
    try {
      await modesApi.remove(mod.id);
      setLoad((prev) => (prev.status === "ready" ? { ...prev, local: prev.local.filter((m) => m.id !== mod.id) } : prev));
      notifyLocalModesUpdated(mod.id, "deleted");
      setConfirmDelete(null);
      setActionNotice({ tone: "success", text: `Deleted mod "${mod.name}".` });
    } catch (err) {
      setActionNotice({ tone: "error", text: structuredError(err)?.message ?? errorMessage(err) });
      setConfirmDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const exportMod = async (mod: LocalModRecord) => {
    if (!modesApi || exportingId !== null) return;
    setExportingId(mod.id);
    setActionNotice(null);
    try {
      const zip = await modesApi.exportZip(mod.id);
      triggerZipDownload(zip.data, zip.filename, zip.type);
      setActionNotice({ tone: "success", text: `Exported "${zip.filename}" as an installable plugin bundle.` });
    } catch (err) {
      setActionNotice({ tone: "error", text: structuredError(err)?.message ?? errorMessage(err) });
    } finally {
      setExportingId(null);
    }
  };

  return (
    <div data-modes-settings className="flex flex-col gap-6">
      <SettingsGroup
        label="Built-in modes"
        id="row-modes-builtin"
        footer="Press Shift+Tab in the composer to cycle Ask before edits, Accept edits, and Plan. Bypass permissions is never the default and always asks for confirmation."
      >
        {DEFAULT_SESSION_MODES.map((m) => (
          <SettingsRow
            key={m.id}
            title={m.label}
            description={m.description}
            control={
              <span className="rounded-sm bg-raised px-2 py-0.5 font-mono text-xs text-fg-3">{m.requires_confirmation ? "confirmation required" : m.id}</span>
            }
          />
        ))}
      </SettingsGroup>

      <SettingsGroup
        label="Local mods"
        id="row-modes-local"
        footer="Local mods use the same modes[] schema as octo.plugin/v1 manifests and appear under Mods in every session's mode picker."
      >
        {!modesApi ? (
          <SettingsRow title="Local mods require a compatible service" description="This connection does not expose the /v1/modes API." />
        ) : (
          <>
            <SettingsRow
              title="Custom modes"
              description="Bundle a base permission mode, system prompt, and path-aware tool policy rules."
              control={
                <Button variant="primary" size="sm" icon={Plus} disabled={health !== "online"} onClick={() => setEditor({ mode: "create" })}>
                  New mod
                </Button>
              }
            />
            {actionNotice && (
              <div className="px-settings-inset py-2">
                <Notice tone={actionNotice.tone}>{actionNotice.text}</Notice>
              </div>
            )}
            {health === "offline" && load.status !== "ready" ? (
              <LoadErrorRow
                what="modes"
                message="Octo's local service is offline"
                hint="Check that Octo's local service is running, then retry."
                onRetry={retry}
              />
            ) : load.status === "loading" ? (
              <div className="px-settings-inset py-3" aria-busy>
                <SkeletonList count={2} size="lg" twoLine />
              </div>
            ) : load.status === "error" ? (
              <LoadErrorRow what="modes" message={load.message} hint="Check that Octo's local service is running, then retry." onRetry={retry} />
            ) : load.local.length === 0 ? (
              <SettingsRow title="No local mods yet" description="Create a custom mode (for example Reviewer or Docs writer) and export it as a .zip plugin." />
            ) : (
              load.local.map((mod) => {
                const policySummary = summarizeToolPolicy(mod.toolPolicy);
                const baseLabel = BASE_LABELS[mod.baseMode ?? "default"] ?? (mod.baseMode || "Ask before edits");
                return (
                  <div key={mod.id} data-local-mod-row={mod.id} className="flex flex-wrap items-start gap-3 px-settings-inset py-4">
                    <span className="mt-0.5 grid size-5 shrink-0 place-items-center text-fg-2">
                      <Glyph icon={Sparkles} size={16} />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-base/5 font-medium text-fg">{mod.name}</span>
                        <span className="rounded-sm bg-raised px-1.5 py-0.5 font-mono text-xs text-fg-3">{mod.id}</span>
                        <span className="rounded-full bg-raised px-2 py-0.5 text-xs text-fg-2 shadow-card">{baseLabel}</span>
                      </div>
                      {mod.description && <p className="max-w-[59ch] text-xs text-pretty text-fg-2">{mod.description}</p>}
                      <p className="text-xs text-fg-3">
                        {[...(mod.systemPrompt ? ["Custom prompt"] : []), ...policySummary, ...(mod.model ? [`Model: ${mod.model}`] : [])].join(" · ") ||
                          "Inherits base mode rules"}
                      </p>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <Button variant="secondary" size="sm" icon={Pencil} disabled={health !== "online"} onClick={() => setEditor({ mode: "edit", mod })}>
                        Edit
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={Download}
                        loading={exportingId === mod.id}
                        disabled={health !== "online" || exportingId !== null}
                        onClick={() => void exportMod(mod)}
                      >
                        Export .zip
                      </Button>
                      <Button variant="danger" size="sm" icon={Trash2} disabled={health !== "online"} onClick={() => setConfirmDelete(mod)}>
                        Delete
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}
      </SettingsGroup>

      <SettingsGroup label="Plugin mods" footer="Installed plugins can contribute modes in their plugin.json manifest.">
        {load.status === "ready" && load.plugin.length > 0 ? (
          load.plugin.map((mod) => {
            const policySummary = summarizeToolPolicy(mod.toolPolicy);
            const baseLabel = BASE_LABELS[mod.baseMode ?? "default"] ?? (mod.baseMode || "Ask before edits");
            return (
              <div key={`${mod.pluginId}:${mod.id}`} data-plugin-mod-row={mod.id} className="flex flex-wrap items-start gap-3 px-settings-inset py-4">
                <span className="mt-0.5 grid size-5 shrink-0 place-items-center text-fg-2">
                  <Glyph icon={Puzzle} size={16} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base/5 font-medium text-fg">{mod.name}</span>
                    <span className="rounded-sm bg-raised px-1.5 py-0.5 font-mono text-xs text-fg-3">{mod.pluginId}</span>
                    <span className="rounded-full bg-raised px-2 py-0.5 text-xs text-fg-2 shadow-card">{baseLabel}</span>
                  </div>
                  {mod.description && <p className="max-w-[59ch] text-xs text-pretty text-fg-2">{mod.description}</p>}
                  {policySummary.length > 0 && <p className="text-xs text-fg-3">{policySummary.join(" · ")}</p>}
                </div>
                <Button variant="quiet" size="sm" icon={SlidersHorizontal} onClick={() => (window.location.hash = settingsHref("plugins"))}>
                  Manage plugin
                </Button>
              </div>
            );
          })
        ) : (
          <SettingsRow
            title="No plugin mods active"
            description="Enable a plugin with modes[] in Settings -> Plugins to use shared team or community modes."
            control={
              <Button variant="quiet" size="sm" onClick={() => (window.location.hash = settingsHref("plugins"))}>
                Open Plugins
              </Button>
            }
          />
        )}
      </SettingsGroup>

      <Presence show={editor !== null}>
        {editor && <ModEditorDialog {...(editor.mode === "edit" ? { initial: editor.mod } : {})} onClose={() => setEditor(null)} onSave={saveMod} />}
      </Presence>

      <Presence show={confirmDelete !== null}>
        {confirmDelete && (
          <Dialog
            title={`Delete "${confirmDelete.name}"?`}
            description="Sessions currently using this mod will fall back to Ask before edits."
            width="sm"
            onClose={() => {
              if (!deleting) setConfirmDelete(null);
            }}
            footer={
              <>
                <Button variant="quiet" size="sm" disabled={deleting} onClick={() => setConfirmDelete(null)}>
                  Cancel
                </Button>
                <Button variant="danger" size="sm" loading={deleting} disabled={deleting} onClick={() => void runDelete(confirmDelete)}>
                  Delete mod
                </Button>
              </>
            }
          >
            <p className="font-mono text-xs text-fg-3">{confirmDelete.id}</p>
          </Dialog>
        )}
      </Presence>
    </div>
  );
}

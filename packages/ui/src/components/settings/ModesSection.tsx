import { Plus } from "lucide-react";
import { DEFAULT_SESSION_MODES } from "../../lib/modes";
import { settingsHref } from "../../lib/route";
import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";
import { SkeletonList } from "../primitives/Skeleton";
import { ModEditorDialog } from "./ModEditorDialog";
import { LocalModRow, ModeTitle, PluginModRow } from "./ModRows";
import { LoadErrorRow, SettingsAddRow, SettingsGroup, SettingsRow } from "./parts";
import { useLocalMods } from "./useLocalMods";

/**
 * Settings -> Modes (`#/settings/modes`):
 * Built-in mode reference, local Mods CRUD (same schema as plugin manifest `modes[]`) with `.zip` export,
 * and read-only overview of Mods contributed by installed plugins.
 */
export function ModesSection() {
  const {
    modesApi,
    health,
    load,
    retry,
    editor,
    setEditor,
    confirmDelete,
    setConfirmDelete,
    deleting,
    exportingId,
    actionNotice,
    saveMod,
    runDelete,
    exportMod,
  } = useLocalMods();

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
            // U9 (polish 2026-12): the id is the title's tooltip, not a code chip; a neutral tag says what sets a mode apart.
            title={<ModeTitle name={m.label} id={m.id} tag={m.id === "default" ? "Default" : m.requires_confirmation ? "Asks first" : undefined} />}
            description={m.description}
          />
        ))}
      </SettingsGroup>

      <SettingsGroup
        label="Local modes"
        id="row-modes-local"
        footer="Local modes use the same modes[] schema as octo.plugin/v1 manifests and appear under Custom modes in every session's mode picker."
      >
        {!modesApi ? (
          <SettingsRow title="Local modes require a compatible service" description="This connection does not expose the /v1/modes API." />
        ) : (
          <>
            <SettingsRow
              className="max-settings:hidden"
              title="Custom modes"
              description="Bundle a base permission mode, system prompt, and path-aware tool policy rules."
              control={
                <Button variant="primary" size="sm" icon={Plus} disabled={health !== "online"} onClick={() => setEditor({ mode: "create" })}>
                  New mode
                </Button>
              }
            />
            {health === "online" && (
              <SettingsAddRow className="hidden max-settings:block" label="New mode" icon={Plus} onClick={() => setEditor({ mode: "create" })} />
            )}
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
              <SettingsRow
                title="No local modes yet"
                description="Create a custom mode (for example Reviewer or Docs writer) and export it as a .zip plugin."
              />
            ) : (
              load.local.map((mod) => (
                <LocalModRow
                  key={mod.id}
                  mod={mod}
                  online={health === "online"}
                  exportingId={exportingId}
                  onEdit={() => setEditor({ mode: "edit", mod })}
                  onExport={() => void exportMod(mod)}
                  onDelete={() => setConfirmDelete(mod)}
                />
              ))
            )}
          </>
        )}
      </SettingsGroup>

      <SettingsGroup label="Plugin modes" footer="Installed plugins can contribute modes in their plugin.json manifest.">
        {load.status === "ready" && load.plugin.length > 0 ? (
          load.plugin.map((mod) => <PluginModRow key={`${mod.pluginId}:${mod.id}`} mod={mod} />)
        ) : (
          <SettingsRow
            title="No plugin modes active"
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
            description="Sessions currently using this mode will fall back to Ask before edits."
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
                  Delete mode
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

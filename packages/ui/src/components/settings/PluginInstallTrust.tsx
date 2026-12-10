import { Button } from "../primitives/Button";
import { Dialog } from "../primitives/Dialog";
import { Notice } from "../primitives/Notice";
import { Presence } from "../primitives/Presence";

/** Settings -> Plugins install trust model: the standing warning under the dropzone. */
export function PluginTrustNotice() {
  return (
    <Notice tone="warn" form="block" title="Only install plugins you trust">
      Plugin frontends run in Octo&apos;s page context with no sandbox isolation, and plugin backends run locally with your user account&apos;s permissions.
    </Notice>
  );
}

/** Confirms a picked or dropped plugin archive against the trust model before it is installed and activated. */
export function PluginInstallConfirm({
  file,
  installing,
  onCancel,
  onInstall,
}: {
  file: File | null;
  installing: boolean;
  onCancel(): void;
  onInstall(file: File): void;
}) {
  return (
    <Presence show={file !== null}>
      {file && (
        <Dialog
          title="Install plugin?"
          description="Review the trust model before installing and activating this plugin."
          width="sm"
          onClose={() => {
            if (!installing) onCancel();
          }}
          footer={
            <>
              <Button variant="quiet" size="sm" disabled={installing} onClick={onCancel}>
                Cancel
              </Button>
              <Button variant="primary" size="sm" loading={installing} disabled={installing} onClick={() => onInstall(file)}>
                Install plugin
              </Button>
            </>
          }
        >
          <div data-plugin-install-trust className="flex flex-col gap-3">
            <p className="font-mono text-xs break-all text-fg-2">{file.name}</p>
            <Notice tone="warn" form="block" title="Security notice">
              Plugin frontends run directly in the page context with no isolation, and plugin backends run with your user permissions. Only continue if you
              trust the author of this archive.
            </Notice>
          </div>
        </Dialog>
      )}
    </Presence>
  );
}

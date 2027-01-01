import { useHost } from "../../state/host";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";
import { Spinner } from "../primitives/Status";
import { SettingsGroup, SettingsRow } from "./parts";

function progressLabel(percent: number | null): string {
  if (percent === null) return "Downloading…";
  return `Downloading… ${Math.min(100, Math.max(0, Math.round(percent)))}%`;
}

/** Settings → About: manual update check and install (desktop host provides `appUpdate`). */
export function AppUpdateSection() {
  const appUpdate = useHost().appUpdate;
  if (!appUpdate) return null;
  const { enabled, currentVersion, releasePageUrl, state, check, install, openReleasePage, dismiss } = appUpdate;
  const busy = state.phase === "checking" || state.phase === "downloading" || state.phase === "installing";

  return (
    <SettingsGroup label="Updates" scope="This device">
      <SettingsRow
        rowId="app-update"
        title="App version"
        description={
          enabled
            ? "Octo can install signed updates from GitHub when a newer build is available."
            : "This build does not include signed auto-updates. Download newer builds from GitHub."
        }
        control={<span className="text-sm text-fg-2 tabular-nums">{currentVersion}</span>}
      />
      {state.phase === "available" && (
        <div className="px-settings-inset pb-2">
          <Notice form="block" tone="info" title={`Version ${state.version} is available`}>
            {state.notes.trim() ? state.notes : "A newer Octo build is ready to install."}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void install()} disabled={busy}>
                Install and restart
              </Button>
              <Button size="sm" variant="secondary" onClick={dismiss}>
                Not now
              </Button>
            </div>
          </Notice>
        </div>
      )}
      {state.phase === "downloading" && (
        <div className="px-settings-inset pb-2">
          <Notice form="block" tone="info" title={progressLabel(state.percent)}>
            Octo will restart when the update is installed.
          </Notice>
        </div>
      )}
      {state.phase === "installing" && (
        <div className="px-settings-inset pb-2">
          <Notice form="block" tone="info" title="Installing update…">
            Octo will restart in a moment.
          </Notice>
        </div>
      )}
      {state.phase === "error" && (
        <div className="px-settings-inset pb-2">
          <Notice form="block" tone="warn" title="Could not update">
            {state.message}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={() => void check()}>
                Try again
              </Button>
              <Button size="sm" variant="secondary" onClick={openReleasePage}>
                Open GitHub release
              </Button>
            </div>
          </Notice>
        </div>
      )}
      <SettingsRow
        title="Check for updates"
        description={enabled ? "Looks for a newer signed build on GitHub." : `Latest releases: ${releasePageUrl}`}
        control={
          <div className="flex items-center justify-end gap-2">
            {state.phase === "checking" && <Spinner className="size-4" aria-label="Checking" />}
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void check()}>
              {state.phase === "checking" ? "Checking…" : "Check for updates"}
            </Button>
            {!enabled && (
              <Button size="sm" variant="secondary" onClick={openReleasePage}>
                Download
              </Button>
            )}
          </div>
        }
      />
    </SettingsGroup>
  );
}

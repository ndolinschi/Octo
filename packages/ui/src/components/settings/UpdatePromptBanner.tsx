import { useHost } from "../../state/host";
import { Button } from "../primitives/Button";
import { Notice } from "../primitives/Notice";

/** Desktop startup banner when a signed update is available (install is never automatic). */
export function UpdatePromptBanner() {
  const appUpdate = useHost().appUpdate;
  if (!appUpdate || appUpdate.state.phase !== "available") return null;
  const { state, install, dismiss } = appUpdate;
  if (state.phase !== "available") return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-10 z-50 flex justify-center px-4">
      <div className="pointer-events-auto w-full max-w-xl">
        <Notice form="block" tone="info" title={`Octo ${state.version} is available`}>
          {state.notes.trim() ? state.notes : "Install the update when you are ready; Octo will restart."}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" onClick={() => void install()}>
              Install and restart
            </Button>
            <Button size="sm" variant="secondary" onClick={dismiss}>
              Not now
            </Button>
          </div>
        </Notice>
      </div>
    </div>
  );
}
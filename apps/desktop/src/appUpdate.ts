import { isSemverNewer } from "@octo/ui";
import { appVersion, RELEASES_PAGE, updaterEnabled } from "./appVersion";

export type UpdateProgress = { downloaded: number; total: number | null };

export type AvailableUpdate = {
  version: string;
  notes: string;
  currentVersion: string;
};

export type AppUpdateState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "available"; update: AvailableUpdate }
  | { phase: "downloading"; update: AvailableUpdate; progress: UpdateProgress }
  | { phase: "installing"; update: AvailableUpdate }
  | { phase: "error"; message: string };

export function initialUpdateState(): AppUpdateState {
  return { phase: "idle" };
}

export function describeUpdateError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/unavailable|not configured|pubkey/i.test(msg)) {
    return "Automatic updates are not available for this build. Download the latest release from GitHub instead.";
  }
  return msg || "Could not check for updates. Try again or download the latest release from GitHub.";
}

export async function checkForAppUpdate(current = appVersion()): Promise<AvailableUpdate | null> {
  if (!updaterEnabled()) return null;
  const { check } = await import("@tauri-apps/plugin-updater");
  const found = await check();
  if (!found) return null;
  const version = found.version;
  if (!isSemverNewer(version, current)) return null;
  return {
    version,
    notes: found.body ?? "",
    currentVersion: current,
  };
}

export async function downloadAndInstallUpdate(
  onProgress: (progress: UpdateProgress) => void,
): Promise<void> {
  const { check } = await import("@tauri-apps/plugin-updater");
  const found = await check();
  if (!found) throw new Error("No update is available anymore.");
  let total: number | null = null;
  let downloaded = 0;
  await found.downloadAndInstall((event) => {
    if (event.event === "Started") total = event.data.contentLength ?? null;
    if (event.event === "Progress") downloaded += event.data.chunkLength;
    onProgress({ downloaded, total });
  });
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await relaunch();
}

export function releasePageUrl(): string {
  return RELEASES_PAGE;
}
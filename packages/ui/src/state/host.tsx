import { createContext, useContext } from "react";
import type { HostAppUpdate } from "../lib/appUpdate";
import type { RemoteDevice } from "../lib/remoteDevice";

export type ConnectedComputer = {
  id: string;
  name: string;
  status: "online" | "offline" | "reconnecting" | "auth_error";
  transport?: "lan" | "tunnel";
  remoteDevice?: RemoteDevice;
  offlineSnapshot?: { cachedAt: string; hostName: string } | null;
  error?: string;
};

/** What an embedding shell (e.g. an editor or iOS wrapper) can offer the UI. Every member is optional. */
export type HostCapabilities = {
  openFile?(path: string, folderLabel?: string): void;
  openProjectInEditor?(projectId: string): void;
  pickFolder?(): Promise<string | null>;
  /** The host's own image dialog (the composer's "+ → Image…"); without it the UI opens the platform's file dialog. */
  pickImages?(): Promise<File[]>;
  theme?: "dark" | "light";
  /** Restarts the harness (and the shell's other sidecars), for settings that apply after a restart (decision 59). */
  restart?(): void;
  /** The shell starts and stops the harness itself (the packaged app): the offline screen then has no developer commands. */
  managesHarness?: boolean;
  /** Direction 7: force the phone layout (the mobile web client) or keep the desktop one; omitted: `PHONE_QUERY` decides. */
  layout?: "phone" | "desktop";
  /**
   * Remote access: the UI runs on a paired device (mobile web or native iPad/iOS client). What the harness refuses to a
   * device is hidden or disabled (`lib/remoteDevice`).
   */
  remoteDevice?: RemoteDevice;
  /** Native notification delivery when `window.Notification` is unavailable (iOS WKWebView). */
  notify?(event: { id: string; title: string; body: string; onClick?: () => void }): void;
  /** Native app icon badge count sync. */
  setBadgeCount?(count: number): void;
  /** Native haptic feedback for key mobile interactions. */
  haptic?(kind: "selection" | "impact" | "success" | "error"): void;
  /** Native file share sheet (iOS UIActivityViewController). */
  shareFile?(file: { name: string; content: string | Uint8Array; mimeType: string }): Promise<void>;
  /** Opens the native laptop host picker / pairing switcher. */
  openHostSwitcher?(): void;
  /** Opens the native iPad local scratchpad notes and offline prompt queue drawer. */
  openLocalDrawer?(): void;
  /** Metadata about the active offline snapshot when browsing a cached laptop offline. */
  offlineSnapshot?: { cachedAt: string; hostName: string } | null;
  /** Connected computers in parallel-computers mode (iPad). Omitted on single-host shells (desktop, web). */
  computers?: readonly ConnectedComputer[];
  /** Returns the owning computer id for a scoped projectId, or null when unscoped. */
  computerOfProject?(projectId: string): string | null;
  /** Notifies the host shell when the active route project changes so per-computer capabilities stay in sync. */
  onActiveProjectChange?(projectId: string | null): void;
  /** Reconnects a single computer by id. */
  reconnectComputer?(computerId: string): void;
  /** Disconnects a single computer from the parallel workspace. */
  disconnectComputer?(computerId: string): void;
  /** Desktop auto-update (Tauri updater); omitted on web, demo, and unsigned builds. */
  appUpdate?: HostAppUpdate;
};

const HostContext = createContext<HostCapabilities>({});

export const HostProvider = HostContext.Provider;

export function useHost(): HostCapabilities {
  return useContext(HostContext);
}

export { hydratePrefs, onPrefWrite, snapshotPrefs } from "../lib/storage";

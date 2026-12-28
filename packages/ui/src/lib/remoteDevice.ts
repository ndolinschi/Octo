/**
 * Remote access (spec 2026-11-14-remote-access-mobile-design.md, `HostCapabilities.remoteDevice`): what a paired device may
 * do, so the UI hides or disables what the harness would refuse through the tunnel (`remote_forbidden`,
 * `remote_read_only`; the allow-list is `apps/harness/internal/remoteaccess/rules.go`). The harness stays the authority:
 * these only keep the person from reaching a refusal.
 */
export type RemoteDevice = {
  /** The device may only read (a per-device switch on the computer). */
  readOnly: boolean;
  /** What every device may do beyond reading (`HARNESS_REMOTE_ALLOW`, plus `"workspace"` on trusted LAN): "send", "answer", "stop", "workspace". */
  permissions: readonly string[];
};

/** The one sentence on every entry point a device may not use. */
export const ON_YOUR_COMPUTER = "Change this on your computer";

/**
 * The settings sections a device may change: the ones kept on the device itself (its startup and sidebar choices, its
 * theme) and About, which only reads. Every other section writes the harness's settings, providers, secrets, remote access,
 * plugins, project commands, memory or budgets, which are local only.
 */
const DEVICE_SECTIONS: ReadonlySet<string> = new Set(["general", "appearance", "about"]);

/** Whether a settings section is closed to this device (no device: never). */
export function sectionLocked(device: RemoteDevice | undefined, section: string): boolean {
  return device !== undefined && !DEVICE_SECTIONS.has(section);
}

/** Whether this device may do `what` beyond reading (no device: always). */
export function deviceMay(device: RemoteDevice | undefined, what: "send" | "answer" | "stop"): boolean {
  return device === undefined || (!device.readOnly && device.permissions.includes(what));
}

/**
 * Whether this device has full interactive workspace capabilities (file edits, terminal, processes, LSP, notes, reviews)
 * over trusted LAN (`"workspace"` permission; never granted over a public Cloudflare tunnel).
 */
export function deviceMayWorkspace(device: RemoteDevice | undefined): boolean {
  return device === undefined || (!device.readOnly && device.permissions.includes("workspace"));
}

/**
 * Whether this device may change the project or run its commands (create, edit or remove projects, project settings,
 * commands, secrets): never for remote devices.
 */
export function mayChangeProject(device: RemoteDevice | undefined): boolean {
  return device === undefined;
}

/**
 * Whether this device may answer an approval beyond the one request: "Always allow" (a saved rule), "Allow … for this
 * request", "Allow all until this request ends", or an ACP agent's own "always" option. Allowed locally and on LAN full-workspace
 * devices; refused (`403 remote_decision_forbidden`) over tunnels or standard devices.
 */
export function mayGrantBeyondOnce(device: RemoteDevice | undefined): boolean {
  return device === undefined || deviceMayWorkspace(device);
}

/**
 * Tools whose feature APIs are ClassDeny (`browser`) or ClassWorkspace (`terminal`, `processes`) in
 * `apps/harness/internal/remoteaccess/rules.go`.
 */
const DEVICE_ALWAYS_DENIED_TOOLS: ReadonlySet<string> = new Set(["browser"]);
const DEVICE_WORKSPACE_TOOLS: ReadonlySet<string> = new Set(["terminal", "processes"]);

/** Whether this device may open a dock tool (no device: always). */
export function deviceMayOpenTool(device: RemoteDevice | undefined, tool: string): boolean {
  if (device === undefined) return true;
  if (DEVICE_ALWAYS_DENIED_TOOLS.has(tool)) return false;
  if (DEVICE_WORKSPACE_TOOLS.has(tool)) return deviceMayWorkspace(device);
  return true;
}

/** Whether an Octo slash command would only end in a refusal on this device. */
export function slashLocked(device: RemoteDevice | undefined, name: string): boolean {
  if (name === "settings") return !mayChangeProject(device);
  return (name === "compact" || name === "clear" || name === "remember") && !deviceMayWorkspace(device);
}

/** Settings sections a paired device may still use (must stay in sync with {@link DEVICE_SECTIONS}). */
export const DEVICE_OPEN_SECTION_COUNT = DEVICE_SECTIONS.size;

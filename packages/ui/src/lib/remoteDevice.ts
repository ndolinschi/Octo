/**
 * Remote access (spec 2026-11-14-remote-access-mobile-design.md, `HostCapabilities.remoteDevice`): what a paired device may
 * do, so the UI hides or disables what the harness would refuse through the tunnel (`remote_forbidden`,
 * `remote_read_only`; the allow-list is `apps/harness/internal/remoteaccess/rules.go`). The harness stays the authority:
 * these only keep the person from reaching a refusal.
 */
export type RemoteDevice = {
  /** The device may only read (a per-device switch on the computer). */
  readOnly: boolean;
  /** What every device may do beyond reading (`HARNESS_REMOTE_ALLOW`): "send", "answer", "stop". */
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
 * Whether this device may change the project or run its commands (create, edit or remove projects, project settings,
 * commands, secrets): never through the tunnel.
 */
export function mayChangeProject(device: RemoteDevice | undefined): boolean {
  return device === undefined;
}

/**
 * Whether this device may answer an approval beyond the one request: "Always allow" (a saved rule), "Allow … for this
 * request", "Allow all for this request", or an ACP agent's own "always" option. A paired device may not (the harness
 * refuses it, `403 remote_decision_forbidden`): it allows or denies once. No device: always.
 */
export function mayGrantBeyondOnce(device: RemoteDevice | undefined): boolean {
  return device === undefined;
}

/**
 * Tools whose feature APIs are ClassDeny for every method in the remote-access allow-list
 * (`apps/harness/internal/remoteaccess/rules.go`: `/browser`, `/terminals`, `/processes`).
 * Files, changes, review, memory and the rest stay available: the device may still read them
 * (GET of project paths is ClassRead). The harness remains the authority.
 */
const DEVICE_DENIED_TOOLS: ReadonlySet<string> = new Set(["browser", "terminal", "processes"]);

/** Whether this device may open a dock tool (no device: always). */
export function deviceMayOpenTool(device: RemoteDevice | undefined, tool: string): boolean {
  return device === undefined || !DEVICE_DENIED_TOOLS.has(tool);
}

/** Settings sections a paired device may still use (must stay in sync with {@link DEVICE_SECTIONS}). */
export const DEVICE_OPEN_SECTION_COUNT = DEVICE_SECTIONS.size;

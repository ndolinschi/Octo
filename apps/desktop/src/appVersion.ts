import { UI_VERSION } from "@octo/ui";

type ViteEnv = { VITE_APP_VERSION?: string; VITE_TAURI_UPDATER?: string };
const env: ViteEnv | undefined =
  typeof import.meta.env === "object" ? (import.meta.env as ViteEnv) : undefined;
const fromEnv = env?.VITE_APP_VERSION;

/** App semver baked in at build time (falls back to the shared UI package version in dev). */
export function appVersion(): string {
  return typeof fromEnv === "string" && fromEnv.length > 0 ? fromEnv : UI_VERSION;
}

export function updaterEnabled(): boolean {
  return env?.VITE_TAURI_UPDATER === "1";
}

export const RELEASES_PAGE = "https://github.com/ndolinschi/Octo/releases/latest";
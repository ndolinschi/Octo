import type { ModeEnforcement, SessionModeInfo } from "@octo/agent-client";

/**
 * Active mode state for the composer pill and Shift+Tab cycling.
 * When `sessionBacked` is true, changes persist to the session via `PUT .../mode` and sync via `session.mode_updated`.
 */
export type ComposerMode = {
  value: string;
  enforcement: ModeEnforcement;
  modes: readonly SessionModeInfo[];
  sessionBacked: boolean;
  isDefault: boolean;
  busy?: boolean;
  choose(mode: string, opts?: { confirmed?: boolean }): Promise<void> | void;
  cycle(): void;
  makeDefault?: (() => Promise<void>) | undefined;
};

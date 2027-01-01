export type AppUpdateViewState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "available"; version: string; notes: string; currentVersion: string }
  | { phase: "downloading"; version: string; notes: string; percent: number | null }
  | { phase: "installing"; version: string }
  | { phase: "error"; message: string };

export type HostAppUpdate = {
  enabled: boolean;
  currentVersion: string;
  releasePageUrl: string;
  state: AppUpdateViewState;
  check(): Promise<void>;
  install(): Promise<void>;
  openReleasePage(): void;
  dismiss(): void;
};

export { OctoApp, type OctoAppProps } from "./app/OctoApp";
export { hydratePrefs, onPrefWrite, snapshotPrefs, type ConnectedComputer, type HostCapabilities } from "./state/host";
export type { AppUpdateViewState, HostAppUpdate } from "./lib/appUpdate";
export { isSemverNewer } from "./lib/semver";
export { UI_VERSION } from "./lib/version";
export { type WindowChrome } from "./state/chrome";
export { DEFAULT_TAB_FLAGS, type TabFeatureFlags, type TabFeatureOverrides } from "./state/tabFlags";

export { OctoApp, type OctoAppProps } from "./app/OctoApp";
export { hydratePrefs, onPrefWrite, snapshotPrefs, type ConnectedComputer, type HostCapabilities } from "./state/host";
export type { AppUpdateViewState, HostAppUpdate } from "./state/appUpdate";
export { isSemverNewer } from "./state/semver";
export { UI_VERSION } from "./state/version";
export { type WindowChrome } from "./state/chrome";
export { DEFAULT_TAB_FLAGS, type TabFeatureFlags, type TabFeatureOverrides } from "./state/tabFlags";

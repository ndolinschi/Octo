import type { ExtensionManifest } from "@octo/agent-client";
import type { StoredDemoExtension } from "./extensionTypes";

/** `?plugin_error=1`: whether the demo also seeds a plugin in the error state (manifest missing required permissions). */
export const showPluginErrorDemo = (): boolean => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("plugin_error") === "1";

/** A demo plugin whose manifest omits the frontend slot, panel and event permissions, so it shows its validation errors. */
export function seedUnverifiedExtension(): StoredDemoExtension {
  const now = new Date().toISOString();
  const badManifest: ExtensionManifest = {
    apiVersion: "octo.plugin/v1",
    id: "octo.unverified-slots",
    name: "Unverified Slot Widget",
    version: "0.4.1",
    description: "Example extension whose manifest omits required frontend slot and event permissions.",
    permissions: ["config:read"],
    frontend: { entry: "frontend/index.js", slots: ["header.actions"], panels: [{ id: "panel", title: "Widget" }] },
    subscribedEvents: ["harness.turn.completed"],
  };
  return {
    record: {
      id: badManifest.id,
      name: badManifest.name,
      version: badManifest.version,
      apiVersion: badManifest.apiVersion,
      ...(badManifest.description ? { description: badManifest.description } : {}),
      status: "error",
      enabled: false,
      permissions: badManifest.permissions,
      manifest: badManifest,
      config: {},
      installedAt: now,
      updatedAt: now,
      lastError: 'Missing required permissions: "ui:slots", "ui:panel", "events:subscribe"',
      validationErrors: [
        'frontend.slots requires "ui:slots" permission',
        'frontend.panels requires "ui:panel" permission',
        'subscribedEvents requires "events:subscribe" permission',
      ],
    },
    assets: new Map(),
    stats: { httpRequests: 0, turnsStarted: 0, turnsCompleted: 0, toolCalls: 0, blockedTools: 0, redactions: 0, eventsReceived: 0 },
  };
}

import type { ExtensionRecord } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PluginRow } from "./PluginParts";

test("PluginRow renders validationErrors and frontend activation errors as Error status instead of Active", () => {
  const record: ExtensionRecord = {
    id: "octo.missing-perms",
    name: "Missing Perms",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions: ["ui:slots"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id: "octo.missing-perms",
      name: "Missing Perms",
      version: "1.0.0",
      permissions: ["ui:slots"],
      modes: [{ id: "rev", name: "Reviewer", baseMode: "plan" }],
      tools: [{ name: "stats", description: "Return stats" }],
    },
    config: {},
    installedAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    validationErrors: ['Missing permission "events:subscribe" required by subscribedEvents'],
  };

  const html = renderToStaticMarkup(
    createElement(PluginRow, {
      record,
      configuring: false,
      configSession: null,
      onToggle: async () => undefined,
      onOpenConfigure: async () => undefined,
      onCloseConfigure: () => undefined,
      onSaveConfig: async () => undefined,
      onRequestUninstall: () => undefined,
    }),
  );

  assert.match(html, /Error/);
  assert.doesNotMatch(html, />Active</);
  assert.match(html, /Permission validation failed/);
  assert.match(html, /events:subscribe/);
  assert.match(html, /1 mode/);
  assert.match(html, /1 tool/);
});

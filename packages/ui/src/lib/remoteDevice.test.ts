import assert from "node:assert/strict";
import test from "node:test";
import {
  DEVICE_OPEN_SECTION_COUNT,
  deviceMay,
  deviceMayOpenTool,
  deviceMayWorkspace,
  mayChangeProject,
  mayGrantBeyondOnce,
  sectionLocked,
  type RemoteDevice,
} from "./remoteDevice";

const full: RemoteDevice = { readOnly: false, permissions: ["send", "answer", "stop"] };
const lanWorkspace: RemoteDevice = { readOnly: false, permissions: ["send", "answer", "stop", "workspace"] };
const readOnlyWorkspace: RemoteDevice = { readOnly: true, permissions: ["send", "answer", "stop", "workspace"] };
const readOnly: RemoteDevice = { readOnly: true, permissions: ["send", "answer", "stop"] };
const noSend: RemoteDevice = { readOnly: false, permissions: ["answer"] };

test("without a device nothing is locked", () => {
  for (const s of ["general", "providers", "remote", "commands"]) assert.equal(sectionLocked(undefined, s), false);
  assert.equal(deviceMay(undefined, "send"), true);
  assert.equal(deviceMayWorkspace(undefined), true);
  assert.equal(mayChangeProject(undefined), true);
});

test("a device keeps only the sections stored on it and About", () => {
  const open = ["general", "appearance", "privacy", "remote", "about", "providers", "models", "integrations", "editor", "commands", "memory", "usage"].filter(
    (s) => !sectionLocked(full, s) && !sectionLocked(lanWorkspace, s),
  );
  assert.deepEqual(open, ["general", "appearance", "about"]);
});

test("send, answer, stop and workspace follow the device's permissions and its read-only switch", () => {
  assert.equal(deviceMay(full, "send"), true);
  assert.equal(deviceMayWorkspace(full), false);
  assert.equal(deviceMayWorkspace(lanWorkspace), true);
  assert.equal(deviceMayWorkspace(readOnlyWorkspace), false);
  assert.equal(deviceMay(readOnly, "send"), false);
  assert.equal(deviceMay(readOnly, "answer"), false);
  assert.equal(deviceMay(noSend, "send"), false);
  assert.equal(deviceMay(noSend, "answer"), true);
});

test("a device never changes a project", () => {
  assert.equal(mayChangeProject(full), false);
  assert.equal(mayChangeProject(lanWorkspace), false);
  assert.equal(mayChangeProject(readOnly), false);
});

test("approval scope follows workspace permission on LAN", () => {
  assert.equal(mayGrantBeyondOnce(undefined), true);
  assert.equal(mayGrantBeyondOnce(full), false);
  assert.equal(mayGrantBeyondOnce(noSend), false);
  assert.equal(mayGrantBeyondOnce(lanWorkspace), true);
  assert.equal(mayGrantBeyondOnce(readOnlyWorkspace), false);
});

test("tools follow always-deny vs workspace vs read-safe rules", () => {
  assert.equal(deviceMayOpenTool(undefined, "browser"), true);
  assert.equal(deviceMayOpenTool(undefined, "terminal"), true);
  assert.equal(deviceMayOpenTool(full, "browser"), false);
  assert.equal(deviceMayOpenTool(full, "terminal"), false);
  assert.equal(deviceMayOpenTool(full, "processes"), false);
  assert.equal(deviceMayOpenTool(lanWorkspace, "browser"), false);
  assert.equal(deviceMayOpenTool(lanWorkspace, "terminal"), true);
  assert.equal(deviceMayOpenTool(lanWorkspace, "processes"), true);
  assert.equal(deviceMayOpenTool(readOnlyWorkspace, "terminal"), false);
  assert.equal(deviceMayOpenTool(readOnlyWorkspace, "processes"), false);
  assert.equal(deviceMayOpenTool(full, "files"), true);
  assert.equal(deviceMayOpenTool(full, "changes"), true);
  assert.equal(deviceMayOpenTool(full, "review"), true);
  assert.equal(deviceMayOpenTool(full, "side"), true);
  assert.equal(deviceMayOpenTool(readOnly, "files"), true);
  assert.equal(deviceMayOpenTool(readOnly, "browser"), false);
});

test("DEVICE_OPEN_SECTION_COUNT is general, appearance and about", () => {
  assert.equal(DEVICE_OPEN_SECTION_COUNT, 3);
});

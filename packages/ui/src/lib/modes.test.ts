import type { SessionModeInfo } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { planError } from "./modeLabels";
import {
  DEFAULT_SESSION_MODES,
  canonicalSessionMode,
  effectiveMode,
  enforcementBadge,
  modeNote,
  modeToSend,
  nextMode,
  nextSafeSessionMode,
  requiresModeConfirmation,
  resolveAvailableModes,
  sessionModeNote,
} from "./modes";

test("Shift+Tab cycles agent, autopilot, ask, plan and back", () => {
  assert.equal(nextMode("agent"), "autopilot");
  assert.equal(nextMode("autopilot"), "ask");
  assert.equal(nextMode("ask"), "plan");
  assert.equal(nextMode("plan"), "agent");
});

test("effective mode: the message's choice, else the project's default, else agent", () => {
  assert.equal(effectiveMode("plan", "ask"), "plan");
  assert.equal(effectiveMode("autopilot", "agent"), "autopilot");
  assert.equal(effectiveMode(null, "ask"), "ask");
  assert.equal(effectiveMode(null, undefined), "agent");
});

test("only a differing mode is sent as an override", () => {
  assert.equal(modeToSend(null, "ask"), null);
  assert.equal(modeToSend("ask", "ask"), null);
  assert.equal(modeToSend("plan", "ask"), "plan");
  assert.equal(modeToSend("autopilot", "agent"), "autopilot");
  assert.equal(modeToSend("autopilot", "autopilot"), null);
  assert.equal(modeToSend("agent", undefined), null);
  assert.equal(modeToSend("agent", "plan"), "agent");
});

test("special modes say so in one line; agent says nothing", () => {
  assert.equal(modeNote("agent"), null);
  assert.match(modeNote("autopilot") ?? "", /judge/i);
  assert.match(modeNote("ask") ?? "", /read-only/);
  assert.match(modeNote("plan") ?? "", /read-only/);
});

test("plan errors", () => {
  assert.equal(planError("plan_not_pending")?.refresh, true);
  assert.equal(planError("turn_in_progress")?.refresh, false);
  assert.equal(planError("other"), null);
});

test("Shift+Tab cycles safe built-in session modes and never lands on Bypass", () => {
  assert.equal(canonicalSessionMode(""), "default");
  assert.equal(canonicalSessionMode("agent"), "default");
  assert.equal(nextSafeSessionMode("default", DEFAULT_SESSION_MODES), "accept_edits");
  assert.equal(nextSafeSessionMode("accept_edits", DEFAULT_SESSION_MODES), "plan");
  assert.equal(nextSafeSessionMode("plan", DEFAULT_SESSION_MODES), "default");
  // Cycling out of bypass returns safely to default.
  assert.equal(nextSafeSessionMode("bypass", DEFAULT_SESSION_MODES), "default");
});

test("requiresModeConfirmation flags bypass and bypass-based mods", () => {
  const bypass = DEFAULT_SESSION_MODES.find((m) => m.id === "bypass");
  const plan = DEFAULT_SESSION_MODES.find((m) => m.id === "plan");
  assert.equal(requiresModeConfirmation(bypass, "bypass"), true);
  assert.equal(requiresModeConfirmation(undefined, "bypass"), true);
  const yolo: SessionModeInfo = { id: "mod:yolo", label: "YOLO", group: "mod", source: "local", enforcement: "octo", base_mode: "bypass" };
  assert.equal(requiresModeConfirmation(yolo, "mod:yolo"), true);
  assert.equal(requiresModeConfirmation(plan, "plan"), false);
});

test("enforcementBadge and sessionModeNote", () => {
  assert.equal(enforcementBadge("native"), "Native");
  assert.equal(enforcementBadge("octo"), "Enforced by Octo");
  assert.equal(sessionModeNote("default"), null);
  assert.equal(sessionModeNote("accept_edits"), null);
  assert.match(sessionModeNote("plan") ?? "", /read-only/);
  assert.match(sessionModeNote("bypass") ?? "", /without asking/i);
  assert.match(
    sessionModeNote("mod:reviewer", {
      id: "mod:reviewer",
      label: "Reviewer",
      description: "Read-only code review",
      group: "mod",
      source: "local",
      enforcement: "octo",
    }) ?? "",
    /Reviewer/,
  );
});

test("resolveAvailableModes prefers fresh getModes over stale activeSession.available_modes, and honors newer SSE updates", () => {
  const initialSessionModes = [
    ...DEFAULT_SESSION_MODES,
    { id: "mod:old", label: "Old", group: "mod" as const, source: "local" as const, enforcement: "octo" as const },
  ];
  const freshGetModes = [
    ...DEFAULT_SESSION_MODES,
    { id: "mod:new", label: "New", group: "mod" as const, source: "local" as const, enforcement: "octo" as const },
  ];
  const sseUpdatedModes = [
    ...DEFAULT_SESSION_MODES,
    { id: "acp:dontAsk", label: "Don't Ask", group: "native" as const, source: "acp" as const, enforcement: "native" as const },
  ];

  // Before getModes completes: falls back to session's available_modes.
  assert.deepEqual(resolveAvailableModes(null, "p1:s1", initialSessionModes), initialSessionModes);

  // After modes.updated triggers getModes(p1) while activeSession.available_modes stays unchanged: prefers fresh getModes!
  const fetched = { scopeKey: "p1:s1", modes: freshGetModes, sessionModesRef: initialSessionModes };
  assert.deepEqual(resolveAvailableModes(fetched, "p1:s1", initialSessionModes), freshGetModes);

  // When a newer SSE session.mode_updated replaces activeSession.available_modes with a new array reference: honors SSE!
  assert.deepEqual(resolveAvailableModes(fetched, "p1:s1", sseUpdatedModes), sseUpdatedModes);

  // When switching to another session scope before its getModes resolves: ignores stale fetched list from p1:s1.
  assert.deepEqual(resolveAvailableModes(fetched, "p1:s2", initialSessionModes), initialSessionModes);
  assert.deepEqual(resolveAvailableModes(fetched, "p1:s2", undefined), DEFAULT_SESSION_MODES);
});

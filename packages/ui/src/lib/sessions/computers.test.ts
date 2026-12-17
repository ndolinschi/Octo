import assert from "node:assert/strict";
import test from "node:test";
import {
  computerNameForProject,
  computerSectionLabel,
  findComputerForProject,
  groupByComputer,
  parseClosedComputers,
  sessionItemKey,
  type ComputerRef,
} from "./computers";

const COMPUTERS: ComputerRef[] = [
  { id: "h1", name: "Mac", status: "online" },
  { id: "h2", name: "Mac 2", status: "offline" },
];

test("computerSectionLabel formats mode-specific headers", () => {
  assert.equal(computerSectionLabel("sessions", "Mac"), "Sessions · Mac");
  assert.equal(computerSectionLabel("sessions", "Mac 2"), "Sessions · Mac 2");
  assert.equal(computerSectionLabel("tree", "Mac"), "Projects · Mac");
  assert.equal(computerSectionLabel("projects", "Mac 2"), "Projects · Mac 2");
});

test("groupByComputer partitions items by computer in computer order", () => {
  const items = [
    { id: "1", projectId: "h~h2~p1" },
    { id: "2", projectId: "h~h1~p1" },
    { id: "3", projectId: "unscoped" },
  ];
  const ofProj = (pid: string) => (pid.startsWith("h~h1~") ? "h1" : pid.startsWith("h~h2~") ? "h2" : null);
  const grouped = groupByComputer(items, COMPUTERS, (x) => x.projectId, ofProj);

  assert.deepEqual(
    grouped.get("h1")?.map((x) => x.id),
    ["2", "3"],
  );
  assert.deepEqual(
    grouped.get("h2")?.map((x) => x.id),
    ["1"],
  );
});

test("computerNameForProject returns display name only when 2+ computers are connected", () => {
  const ofProj = (pid: string) => (pid.startsWith("h~h1~") ? "h1" : pid.startsWith("h~h2~") ? "h2" : null);
  assert.equal(computerNameForProject(COMPUTERS.slice(0, 1), ofProj, "h~h1~p1"), null);
  assert.equal(computerNameForProject(COMPUTERS, ofProj, "h~h2~p1"), "Mac 2");
  assert.equal(findComputerForProject(COMPUTERS.slice(0, 1), ofProj, "h~h1~p1")?.name, "Mac");
});

test("parseClosedComputers validates stored map and sessionItemKey disambiguates colliding session IDs", () => {
  assert.deepEqual(parseClosedComputers(null), {});
  assert.deepEqual(parseClosedComputers(["bad"]), {});
  assert.deepEqual(parseClosedComputers({ h1: true, h2: "yes", h3: false }), { h1: true, h3: false });
  assert.notEqual(sessionItemKey("h~h1~p1", "default"), sessionItemKey("h~h2~p1", "default"));
});

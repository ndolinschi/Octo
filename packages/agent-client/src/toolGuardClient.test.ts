import assert from "node:assert/strict";
import test from "node:test";
import { BridgeError } from "./client";
import { createToolGuardApi } from "./toolGuardClient";

test("listBlocked returns items and maps 404 to empty", async () => {
  let hit = 0;
  const api = createToolGuardApi({
    request: async (method) => {
      assert.equal(method, "GET");
      hit++;
      if (hit === 1) return { items: [{ id: "1", timestamp: "t", tool: "bash", reason: "nope" }], total: 1 };
      throw new BridgeError(404, "not_found", "missing");
    },
  });
  const ok = await api.listBlocked({ projectId: "p1" });
  assert.equal(ok.total, 1);
  const empty = await api.listBlocked();
  assert.deepEqual(empty, { items: [], total: 0 });
});

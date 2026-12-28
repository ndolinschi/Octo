import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BoundedMap } from "../src/bounded-map.js";

describe("BoundedMap LRU", () => {
  it("evicts least-recently-used after get() promotes entries", () => {
    const m = new BoundedMap<string, number>(2);
    m.set("a", 1);
    m.set("b", 2);
    assert.equal(m.get("a"), 1);
    m.set("c", 3);
    assert.equal(m.get("b"), undefined);
    assert.equal(m.get("a"), 1);
    assert.equal(m.get("c"), 3);
  });
});

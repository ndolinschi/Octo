import assert from "node:assert/strict";
import test from "node:test";
import { holdTouch } from "./drag";

test("holdTouch blocks the pan only after the finger has rested on the tab", () => {
  const el = new EventTarget() as HTMLElement;
  const stop = holdTouch(el);
  assert.ok(stop);
  const touch = (type: string, at: number) => {
    const e = new Event(type, { cancelable: true });
    Object.defineProperty(e, "timeStamp", { value: at });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  };
  touch("touchstart", 1000);
  assert.equal(touch("touchmove", 1100), false, "a swipe scrolls the strip");
  assert.equal(touch("touchmove", 1300), true, "a held tab drags");
  stop();
  assert.equal(touch("touchmove", 1400), false);
});

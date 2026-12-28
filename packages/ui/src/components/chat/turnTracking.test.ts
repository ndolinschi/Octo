import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { cancelTurnScrollFrames, clearTurnPromptFlash } from "./turnTracking";

(globalThis as unknown as { window: unknown }).window = globalThis;

test("clearTurnPromptFlash removes data-flash and drops the timeout handle", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const attrs = new Map<string, string>();
  const prompt = {
    setAttribute(k: string, v = "") {
      attrs.set(k, v);
    },
    removeAttribute(k: string) {
      attrs.delete(k);
    },
    getAttribute(k: string) {
      return attrs.has(k) ? (attrs.get(k) ?? "") : null;
    },
  } as unknown as HTMLElement;
  attrs.set("data-flash", "");
  const flashTimer = { current: window.setTimeout(() => undefined, 1600) };
  const flashTarget = { current: prompt };
  clearTurnPromptFlash(flashTimer, flashTarget);
  assert.equal(prompt.getAttribute("data-flash"), null);
  assert.equal(flashTarget.current, null);
  assert.equal(flashTimer.current, 0);
  mock.timers.reset();
});

test("cancelTurnScrollFrames cancels pending animation frame ids", () => {
  const g = globalThis as typeof globalThis & {
    requestAnimationFrame?: typeof requestAnimationFrame;
    cancelAnimationFrame?: typeof cancelAnimationFrame;
  };
  const savedRaf = g.requestAnimationFrame;
  const savedCancel = g.cancelAnimationFrame;
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const cancelled = new Set<number>();
  g.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  g.cancelAnimationFrame = (id) => {
    cancelled.add(id);
    queue.delete(id);
  };
  try {
    const raf1 = { current: 0 };
    const raf2 = { current: 0 };
    raf1.current = requestAnimationFrame(() => undefined);
    cancelTurnScrollFrames(raf1, raf2);
    assert.equal(raf1.current, 0);
    assert.equal(raf2.current, 0);
    assert.equal(cancelled.has(1), true);
    for (const cb of queue.values()) cb(0);
    assert.equal(queue.size, 0);
  } finally {
    g.requestAnimationFrame = savedRaf;
    g.cancelAnimationFrame = savedCancel;
  }
});

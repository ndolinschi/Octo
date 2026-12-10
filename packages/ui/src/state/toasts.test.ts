import assert from "node:assert/strict";
import test from "node:test";
import { clearToasts, dismissToast, getToastsSnapshot, normalizeToastTone, pushToast, subscribeToasts } from "./toasts";

test("normalizeToastTone maps plugin and host tone aliases", () => {
  assert.equal(normalizeToastTone(undefined), "info");
  assert.equal(normalizeToastTone("info"), "info");
  assert.equal(normalizeToastTone("ok"), "ok");
  assert.equal(normalizeToastTone("success"), "ok");
  assert.equal(normalizeToastTone("warn"), "warn");
  assert.equal(normalizeToastTone("warning"), "warn");
  assert.equal(normalizeToastTone("err"), "err");
  assert.equal(normalizeToastTone("error"), "err");
});

test("pushToast, dismissToast, and clearToasts maintain stable snapshots and notify subscribers", () => {
  clearToasts();
  const s0 = getToastsSnapshot();
  assert.equal(s0.length, 0);
  assert.equal(getToastsSnapshot(), s0);

  let notifications = 0;
  const unsub = subscribeToasts(() => {
    notifications += 1;
  });

  try {
    const id1 = pushToast({ title: "Auditor", message: "Reset complete", tone: "success", durationMs: 0 });
    const id2 = pushToast({ message: "Warning notice", tone: "warn", durationMs: 0 });
    const snap = getToastsSnapshot();
    assert.equal(snap.length, 2);
    assert.equal(getToastsSnapshot(), snap);
    assert.equal(snap[0]?.id, id1);
    assert.equal(snap[0]?.tone, "ok");
    assert.equal(snap[0]?.title, "Auditor");
    assert.equal(snap[1]?.id, id2);
    assert.equal(snap[1]?.tone, "warn");
    assert.equal(snap[1]?.title, undefined);
    assert.equal(notifications, 2);

    dismissToast(id1);
    assert.deepEqual(
      getToastsSnapshot().map((t) => t.id),
      [id2],
    );
    assert.equal(notifications, 3);

    // Dismissing unknown id is a no-op.
    dismissToast("missing");
    assert.equal(notifications, 3);

    clearToasts();
    assert.equal(getToastsSnapshot().length, 0);
    assert.equal(notifications, 4);
  } finally {
    unsub();
    clearToasts();
  }
});

test("pushToast caps queue length and auto-dismisses when durationMs elapses", async () => {
  clearToasts();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      ids.push(pushToast({ message: `Toast ${i}`, durationMs: 0 }));
    }
    const snap = getToastsSnapshot();
    assert.equal(snap.length, 5);
    assert.deepEqual(
      snap.map((t) => t.message),
      ["Toast 2", "Toast 3", "Toast 4", "Toast 5", "Toast 6"],
    );

    const shortId = pushToast({ message: "Transient", durationMs: 25 });
    assert.ok(getToastsSnapshot().some((t) => t.id === shortId));
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      getToastsSnapshot().some((t) => t.id === shortId),
      false,
    );
  } finally {
    clearToasts();
  }
});

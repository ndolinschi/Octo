import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { clearToasts, pushToast } from "../../state/toasts";
import { ToastLayer } from "./ToastLayer";

test("ToastLayer renders nothing when empty and renders Octo-tokenized overlay cards when queued", () => {
  clearToasts();
  assert.equal(renderToStaticMarkup(createElement(ToastLayer)), "");

  try {
    pushToast({ title: "Turn Auditor", message: "Reset complete", tone: "success", durationMs: 0 });
    pushToast({ message: "Hook timed out", tone: "error", durationMs: 0 });

    const html = renderToStaticMarkup(createElement(ToastLayer));
    assert.match(html, /data-toast-layer/);
    assert.match(html, /bg-overlay/);
    assert.match(html, /shadow-pop/);
    assert.match(html, /Turn Auditor/);
    assert.match(html, /Reset complete/);
    assert.match(html, /text-ok/);
    assert.match(html, /Hook timed out/);
    assert.match(html, /text-err/);
    assert.match(html, /role="status"/);
    assert.match(html, /role="alert"/);
    assert.match(html, /aria-label="Dismiss Turn Auditor"/);
  } finally {
    clearToasts();
  }
});

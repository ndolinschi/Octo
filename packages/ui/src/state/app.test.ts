import { BridgeError, type Bridge, type BridgeConfig, type ProjectSummary } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider, useApp } from "./app";

function installMinimalDom() {
  const keys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "DocumentFragment",
    "Text",
    "Comment",
    "localStorage",
    "matchMedia",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "addEventListener",
    "removeEventListener",
    "window",
  ] as const;
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));

  class FakeNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: unknown = null;
    childNodes: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    _text = "";
    constructor(nodeType: number, nodeName: string) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
    }
    get textContent(): string {
      if (this.nodeType === 3 || this.nodeType === 8) return this._text;
      let out = "";
      for (const c of this.childNodes) if (c.nodeType !== 8) out += c.textContent;
      return out;
    }
    set textContent(v: string) {
      if (this.nodeType === 3 || this.nodeType === 8) {
        this._text = v;
        return;
      }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v !== "") {
        const t = new FakeNode(3, "#text");
        t._text = v;
        t.ownerDocument = this.ownerDocument;
        this.appendChild(t);
      }
    }
    get nodeValue(): string | null {
      return this.nodeType === 3 || this.nodeType === 8 ? this._text : null;
    }
    set nodeValue(v: string | null) {
      this._text = v ?? "";
    }
    appendChild<T extends FakeNode>(child: T): T {
      return this.insertBefore(child, null);
    }
    insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
      if (child.nodeType === 11) {
        for (const c of [...child.childNodes]) this.insertBefore(c, ref);
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (ref) {
        const idx = this.childNodes.indexOf(ref);
        if (idx >= 0) {
          this.childNodes.splice(idx, 0, child);
          return child;
        }
      }
      this.childNodes.push(child);
      return child;
    }
    removeChild<T extends FakeNode>(child: T): T {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) {
        this.childNodes.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(other: FakeNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }
  class FakeElement extends FakeNode {
    tagName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    attrs = new Map<string, string>();
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    offsetHeight = 0;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return true;
    }
  }
  class FakeDocument extends FakeNode {
    documentElement: FakeElement;
    body: FakeElement;
    head: FakeElement;
    activeElement: FakeNode | null = null;
    defaultView: unknown = globalThis;
    constructor() {
      super(9, "#document");
      this.documentElement = new FakeElement("html");
      this.documentElement.ownerDocument = this;
      this.head = new FakeElement("head");
      this.head.ownerDocument = this;
      this.body = new FakeElement("body");
      this.body.ownerDocument = this;
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(t: string) {
      const n = new FakeElement(t);
      n.ownerDocument = this;
      return n;
    }
    createElementNS(ns: string, t: string) {
      const n = new FakeElement(t);
      n.namespaceURI = ns;
      n.ownerDocument = this;
      return n;
    }
    createTextNode(t: string) {
      const n = new FakeNode(3, "#text");
      n._text = t;
      n.ownerDocument = this;
      return n;
    }
    createComment(t: string) {
      const n = new FakeNode(8, "#comment");
      n._text = t;
      n.ownerDocument = this;
      return n;
    }
    createDocumentFragment() {
      const f = new FakeNode(11, "#document-fragment");
      f.ownerDocument = this;
      return f;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  const doc = new FakeDocument();
  const ls = new Map<string, string>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const setProp = (k: string, v: unknown) => Object.defineProperty(g, k, { value: v, writable: true, configurable: true });
  const fakeWin = Object.create(globalThis) as Record<string, unknown>;
  fakeWin.setTimeout = (fn: () => void, ms?: number) => {
    const t = globalThis.setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
    return t;
  };
  fakeWin.clearTimeout = (id: number) => {
    timers.delete(id);
    globalThis.clearTimeout(id);
  };
  fakeWin.addEventListener = () => {};
  fakeWin.removeEventListener = () => {};

  setProp("IS_REACT_ACT_ENVIRONMENT", true);
  setProp("document", doc);
  setProp("Node", FakeNode);
  setProp("Element", FakeElement);
  setProp("HTMLElement", FakeElement);
  setProp("HTMLIFrameElement", FakeElement);
  setProp("DocumentFragment", FakeNode);
  setProp("Text", FakeNode);
  setProp("Comment", FakeNode);
  setProp("localStorage", {
    getItem: (k: string) => ls.get(k) ?? null,
    setItem: (k: string, v: string) => void ls.set(k, v),
    removeItem: (k: string) => void ls.delete(k),
  });
  setProp("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} }));
  setProp("requestAnimationFrame", (cb: (ts: number) => void) => {
    return globalThis.setTimeout(() => cb(0), 0);
  });
  setProp("cancelAnimationFrame", (id: number) => globalThis.clearTimeout(id));
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp("window", fakeWin);

  return () => {
    for (const t of timers) globalThis.clearTimeout(t);
    timers.clear();
    for (const k of keys) {
      const d = saved.get(k);
      if (d) Object.defineProperty(g, k, d);
      else Reflect.deleteProperty(g, k);
    }
  };
}

test("AppProvider hydrates cached projects/config on non-refused offline cold start, but not on 401 refused", async () => {
  const restore = installMinimalDom();
  const projects: ProjectSummary[] = [
    {
      id: "p1",
      name: "Cached Project",
      description: "",
      status: "idle",
      folder_count: 1,
      agent_count: 0,
      created_at: "2026-12-16T00:00:00Z",
      updated_at: "2026-12-16T00:00:00Z",
    },
  ];
  const cfg = { builtin_loop: { available: true } } as unknown as BridgeConfig;

  let latest: { health: string; cause: string | null; count: number; hasConfig: boolean } | null = null;
  function Probe() {
    const app = useApp();
    latest = {
      health: app.health,
      cause: app.cause,
      count: app.projects?.length ?? 0,
      hasConfig: app.config !== null,
    };
    return null;
  }

  try {
    const container1 = (document as unknown as { createElement(t: string): unknown }).createElement("div") as HTMLElement;
    const offlineBridge = {
      async health() {
        throw new Error("network down");
      },
      async listProjects() {
        return projects;
      },
      async getConfig() {
        return cfg;
      },
    } as unknown as Bridge;

    const root1 = createRoot(container1);
    await act(async () => {
      root1.render(
        createElement(AppProvider, { bridge: offlineBridge, bridgeUrl: "https://test.local", shell: "ios", demo: false, children: createElement(Probe) }),
      );
    });
    for (let i = 0; i < 6; i++) await act(async () => Promise.resolve());
    assert.deepEqual(latest, { health: "offline", cause: null, count: 1, hasConfig: true });
    await act(async () => root1.unmount());

    const container2 = (document as unknown as { createElement(t: string): unknown }).createElement("div") as HTMLElement;
    const refusedBridge = {
      async health() {
        throw new BridgeError(401, "device_expired", "device_expired");
      },
      async listProjects() {
        return projects;
      },
      async getConfig() {
        return cfg;
      },
    } as unknown as Bridge;

    latest = null;
    const root2 = createRoot(container2);
    await act(async () => {
      root2.render(
        createElement(AppProvider, { bridge: refusedBridge, bridgeUrl: "https://test.local", shell: "ios", demo: false, children: createElement(Probe) }),
      );
    });
    for (let i = 0; i < 6; i++) await act(async () => Promise.resolve());
    assert.deepEqual(latest, { health: "offline", cause: "refused", count: 0, hasConfig: false });
    await act(async () => root2.unmount());
  } finally {
    restore();
  }
});

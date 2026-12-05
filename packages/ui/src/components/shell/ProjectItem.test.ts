import type { ProjectSummary } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { OrchestratorState } from "../../lib/orchestrator";
import { ProjectItem } from "./ProjectItem";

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
    ownerDocument: FakeDocument | null = null;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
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
        const t = new FakeText(v);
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
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
  }
  class FakeText extends FakeNode {
    constructor(text: string) {
      super(3, "#text");
      this._text = text;
    }
  }
  class FakeComment extends FakeNode {
    constructor(text: string) {
      super(8, "#comment");
      this._text = text;
    }
  }
  class FakeFragment extends FakeNode {
    constructor() {
      super(11, "#document-fragment");
    }
  }
  class FakeElement extends FakeNode {
    tagName: string;
    namespaceURI = "http://www.w3.org/1999/xhtml";
    attrs = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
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
  }
  class FakeDocument extends FakeNode {
    documentElement: FakeElement;
    body: FakeElement;
    activeElement: FakeNode | null = null;
    defaultView: unknown = globalThis;
    constructor() {
      super(9, "#document");
      this.documentElement = new FakeElement("html");
      this.documentElement.ownerDocument = this;
      this.body = new FakeElement("body");
      this.body.ownerDocument = this;
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
    }
    createElement(tag: string) {
      const el = new FakeElement(tag);
      el.ownerDocument = this;
      return el;
    }
    createElementNS(ns: string, tag: string) {
      const el = new FakeElement(tag);
      el.namespaceURI = ns;
      el.ownerDocument = this;
      return el;
    }
    createTextNode(text: string) {
      const t = new FakeText(text);
      t.ownerDocument = this;
      return t;
    }
    createComment(text: string) {
      const c = new FakeComment(text);
      c.ownerDocument = this;
      return c;
    }
    createDocumentFragment() {
      const f = new FakeFragment();
      f.ownerDocument = this;
      return f;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  const doc = new FakeDocument();
  const setProp = (k: string, v: unknown) => Object.defineProperty(g, k, { value: v, writable: true, configurable: true });
  setProp("IS_REACT_ACT_ENVIRONMENT", true);
  setProp("document", doc);
  setProp("Node", FakeNode);
  setProp("Element", FakeElement);
  setProp("HTMLElement", FakeElement);
  setProp("HTMLIFrameElement", FakeElement);
  setProp("DocumentFragment", FakeFragment);
  setProp("Text", FakeText);
  setProp("Comment", FakeComment);
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp("window", globalThis);
  return {
    doc,
    restore: () => {
      for (const k of keys) {
        const desc = saved.get(k);
        if (desc) Object.defineProperty(g, k, desc);
        else Reflect.deleteProperty(g, k);
      }
    },
  };
}

const project: ProjectSummary = {
  id: "p1",
  name: "Octo",
  description: "",
  status: "running",
  agent_count: 1,
  folder_count: 1,
  created_at: "2026-12-05T00:00:00Z",
  updated_at: "2026-12-05T00:00:00Z",
};
const NOW = Date.parse("2026-12-05T00:05:00Z");
const NOOP = () => undefined;

test("ProjectItem re-renders across needs.waiting transitions (approval -> input -> failed -> approval)", async () => {
  const dom = installMinimalDom();
  try {
    const container = dom.doc.createElement("ul");
    const root = createRoot(container as unknown as HTMLElement);
    const renderWith = async (state: OrchestratorState) => {
      await act(async () => {
        root.render(
          createElement(ProjectItem, {
            project,
            active: false,
            unseen: false,
            state,
            now: NOW,
            onPick: NOOP,
          }),
        );
      });
    };

    try {
      await renderWith({ kind: "needs", error: null, at: null, waiting: "approval" });
      assert.match(container.textContent, /Waiting for your approval/);

      await renderWith({ kind: "needs", error: null, at: null, waiting: "input" });
      assert.match(container.textContent, /Waiting for your answer/);
      assert.doesNotMatch(container.textContent, /Waiting for your approval/);

      await renderWith({ kind: "needs", error: null, at: null });
      assert.match(container.textContent, /Failed/);
      assert.doesNotMatch(container.textContent, /Waiting for your/);

      await renderWith({ kind: "needs", error: null, at: null, waiting: "approval" });
      assert.match(container.textContent, /Waiting for your approval/);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

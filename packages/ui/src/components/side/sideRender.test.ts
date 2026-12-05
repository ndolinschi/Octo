import type { Agent, Bridge, BridgeEvent, Project } from "@octo/agent-client";
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { act, createElement, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { ActivityProvider } from "../../state/activity";
import { AppProvider } from "../../state/app";
import { NavProvider } from "../../state/nav";
import { ProjectProvider } from "../../state/project";

const CSS_HOOK =
  "data:text/javascript," +
  encodeURIComponent(
    'export async function load(u,c,n){if(u.endsWith(".css"))return{format:"module",source:"export default {};",shortCircuit:true};return n(u,c);}',
  );
register(CSS_HOOK, import.meta.url);

const { SidePanel } = await import("./SidePanel");

function installMinimalDom() {
  const keys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "HTMLInputElement",
    "DocumentFragment",
    "Text",
    "Comment",
    "localStorage",
    "sessionStorage",
    "matchMedia",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "ResizeObserver",
    "getComputedStyle",
    "addEventListener",
    "removeEventListener",
    "window",
  ] as const;
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));
  const rafQueue: { id: number; cb: (ts: number) => void }[] = [];
  let nextRaf = 1;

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
    contains(other: FakeNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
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
    readonly isConnected = true;
    clientHeight = 600;
    clientWidth = 800;
    scrollHeight = 600;
    scrollWidth = 800;
    scrollTop = 0;
    scrollLeft = 0;
    value = "";
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
    }
    get children(): FakeElement[] {
      return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement);
    }
    get firstElementChild(): FakeElement | null {
      return this.children[0] ?? null;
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
    focus() {}
    scrollTo(opts?: { top?: number }) {
      if (opts && typeof opts.top === "number") this.scrollTop = opts.top;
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
  const storage = new Map<string, string>();
  const setProp = (k: string, v: unknown) => Object.defineProperty(g, k, { value: v, writable: true, configurable: true });
  setProp("IS_REACT_ACT_ENVIRONMENT", true);
  setProp("document", doc);
  setProp("Node", FakeNode);
  setProp("Element", FakeElement);
  setProp("HTMLElement", FakeElement);
  setProp("HTMLIFrameElement", FakeElement);
  setProp("HTMLInputElement", FakeElement);
  setProp("DocumentFragment", FakeFragment);
  setProp("Text", FakeText);
  setProp("Comment", FakeComment);
  setProp("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  setProp("sessionStorage", g.localStorage);
  setProp("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  setProp("requestAnimationFrame", (cb: (ts: number) => void) => {
    const id = nextRaf++;
    rafQueue.push({ id, cb });
    return id;
  });
  setProp("cancelAnimationFrame", (id: number) => {
    const idx = rafQueue.findIndex((x) => x.id === id);
    if (idx >= 0) rafQueue.splice(idx, 1);
  });
  setProp(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  setProp("getComputedStyle", () => ({ lineHeight: "20px" }));
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp("window", globalThis);
  return {
    doc,
    flushRaf: () => {
      for (const item of rafQueue.splice(0, rafQueue.length)) item.cb(performance.now());
    },
    restore: () => {
      for (const k of keys) {
        const desc = saved.get(k);
        if (desc) Object.defineProperty(g, k, desc);
        else Reflect.deleteProperty(g, k);
      }
    },
  };
}

const agent: Agent = {
  id: "orch",
  project_id: "p1",
  parent_id: null,
  depth: 0,
  role: "orchestrator",
  title: "orch",
  task: "",
  model: "m",
  tier: null,
  status: "running",
  result: null,
  error: null,
  spawn_tool_use_id: null,
  input_tokens: 0,
  output_tokens: 0,
  created_at: "2026-12-05T00:00:00Z",
  started_at: "2026-12-05T00:00:00Z",
  finished_at: null,
};

const project: Project = {
  id: "p1",
  name: "P1",
  description: "",
  instructions: "",
  folders: [],
  models: { orchestrator: "m", fast: "m", balanced: "m", deep: "m" },
  max_depth: 2,
  orchestrator_agent_id: "orch",
  status: "running",
  agent_count: 1,
  folder_count: 0,
  created_at: "2026-12-05T00:00:00Z",
  updated_at: "2026-12-05T00:00:00Z",
};

test("SidePanel Answering leaf streams side.delta without re-rendering on main agent deltas", async () => {
  const dom = installMinimalDom();
  try {
    let onEventCb: ((e: BridgeEvent) => void) | null = null;
    let onOpenCb: (() => void) | null = null;
    const bridge = {
      health: async () => ({ ok: true, version: "1.0.0" }),
      getConfig: async () => ({}) as Awaited<ReturnType<Bridge["getConfig"]>>,
      listProjects: async () => [],
      getProject: async () => project,
      listAgents: async () => [agent],
      listNotes: async () => [],
      listSessions: async () => [],
      listApprovals: async () => [],
      listInputs: async () => [],
      getTranscript: async () => ({ messages: [], compactions: [] }),
      listSide: async () => [{ id: 1, side_id: "s1", role: "user", text: "What?", created_at: "2026-12-05T00:00:00Z" }],
      subscribe: (_pid: string, handlers: { onEvent(e: BridgeEvent): void; onOpen?(): void }) => {
        onEventCb = handlers.onEvent;
        onOpenCb = handlers.onOpen ?? null;
        return () => {
          onEventCb = null;
          onOpenCb = null;
        };
      },
    } as unknown as Bridge;

    let sideCommits = 0;
    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(AppProvider, {
            bridge,
            bridgeUrl: "http://127.0.0.1:8790",
            shell: "web",
            demo: false,
            children: createElement(
              ActivityProvider,
              null,
              createElement(
                NavProvider,
                null,
                createElement(ProjectProvider, {
                  projectId: "p1",
                  children: createElement(
                    Profiler,
                    {
                      id: "side",
                      onRender: () => {
                        sideCommits += 1;
                      },
                    },
                    createElement(SidePanel),
                  ),
                }),
              ),
            ),
          }),
        );
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      await act(async () => {
        onOpenCb?.();
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      // Main-agent deltas must produce 0 SidePanel commits.
      sideCommits = 0;
      for (let i = 0; i < 50; i++) {
        await act(async () => {
          onEventCb?.({ type: "message.delta", seq: i + 1, agent_id: "orch", text: `m${i}` });
          dom.flushRaf();
        });
      }
      assert.equal(sideCommits, 0);

      // Side deltas stream into Answering leaf.
      for (let i = 0; i < 20; i++) {
        await act(async () => {
          onEventCb?.({ type: "side.delta", seq: 100 + i, side_id: "s1", text: `s${i} ` });
          dom.flushRaf();
        });
      }
      assert.ok(sideCommits > 0);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

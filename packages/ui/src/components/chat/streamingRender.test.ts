import type { Agent, Bridge, BridgeEvent, Message, Project } from "@octo/agent-client";
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { act, createElement, memo, Profiler, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useStickToBottom } from "../../lib/useStickToBottom";
import { ActivityProvider } from "../../state/activity";
import { AppProvider } from "../../state/app";
import { ChatSlotsProvider } from "../../state/chatSlots";
import { NavProvider } from "../../state/nav";
import { ProjectProvider, useProject } from "../../state/project";

// Node ESM cannot load CSS side-effect imports directly (`Prose.css`, `CodeBlock.css`); stub them for DOM unit tests.
const CSS_HOOK =
  "data:text/javascript," +
  encodeURIComponent(
    'export async function load(u,c,n){if(u.endsWith(".css"))return{format:"module",source:"export default {};",shortCircuit:true};return n(u,c);}',
  );
register(CSS_HOOK, import.meta.url);

const { ConversationView } = await import("./ConversationView");
const { ActivityLine } = await import("./LiveActivity");
const { useRunHead } = await import("./useRunCard");

function installDom() {
  const keys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "HTMLTextAreaElement",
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
    "IntersectionObserver",
    "MutationObserver",
    "getComputedStyle",
    "CSS",
    "addEventListener",
    "removeEventListener",
    "window",
  ] as const;
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));

  const rafQueue: { id: number; cb: (ts: number) => void }[] = [];
  let nextRaf = 1;
  const resizeObservers: FakeResizeObserver[] = [];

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
    get parentElement(): FakeElement | null {
      return this.parentNode instanceof FakeElement ? this.parentNode : null;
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
    offsetHeight = 0;
    clientHeight = 600;
    clientWidth = 800;
    scrollHeight = 600;
    scrollWidth = 800;
    scrollTop = 0;
    scrollLeft = 0;
    value = "";
    selectionStart: number | null = 0;
    selectionEnd: number | null = 0;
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
      if (k.startsWith("data-")) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[key] = v;
      }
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
    getBoundingClientRect() {
      return { top: 0, bottom: this.clientHeight, left: 0, right: this.clientWidth, width: this.clientWidth, height: this.clientHeight };
    }
    querySelectorAll(sel: string): FakeElement[] {
      const out: FakeElement[] = [];
      const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(sel);
      const walk = (n: FakeNode) => {
        for (const c of n.childNodes) {
          if (c instanceof FakeElement) {
            if (attrMatch?.[1] && c.hasAttribute(attrMatch[1])) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel: string): FakeElement | null {
      return this.querySelectorAll(sel)[0] ?? null;
    }
    closest() {
      return null;
    }
  }
  class FakeDocument extends FakeNode {
    documentElement: FakeElement;
    body: FakeElement;
    head: FakeElement;
    activeElement: FakeNode | null = null;
    visibilityState = "visible";
    defaultView: unknown = globalThis;
    fonts = { addEventListener: () => {}, removeEventListener: () => {} };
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
    getSelection() {
      return null;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }

  class FakeResizeObserver {
    cb: ResizeObserverCallback;
    targets = new Set<FakeElement>();
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      resizeObservers.push(this);
    }
    observe(target: FakeElement) {
      this.targets.add(target);
    }
    unobserve(target: FakeElement) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
    fire(target: FakeElement) {
      if (!this.targets.has(target)) return;
      this.cb(
        [
          {
            target: target as unknown as Element,
            borderBoxSize: [{ blockSize: target.clientHeight, inlineSize: target.clientWidth }],
          } as unknown as ResizeObserverEntry,
        ],
        this as unknown as ResizeObserver,
      );
    }
  }

  class FakeIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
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
  setProp("HTMLTextAreaElement", FakeElement);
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
  setProp("ResizeObserver", FakeResizeObserver);
  setProp("IntersectionObserver", FakeIntersectionObserver);
  setProp("MutationObserver", FakeMutationObserver);
  setProp("getComputedStyle", () => ({ lineHeight: "22px", minHeight: "22px", maxHeight: "220px", overflowY: "auto" }));
  setProp("CSS", { supports: () => true });
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp("window", globalThis);

  const flushRaf = () => {
    for (const item of rafQueue.splice(0, rafQueue.length)) item.cb(performance.now());
  };
  const triggerResize = (el: FakeElement) => {
    for (const ro of resizeObservers) ro.fire(el);
  };
  const restore = () => {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(g, k, desc);
      else Reflect.deleteProperty(g, k);
    }
  };
  return { doc, flushRaf, triggerResize, restore, FakeElement };
}

function makeAgent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    project_id: "p1",
    parent_id: null,
    depth: 0,
    role: "orchestrator",
    title: id,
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
    ...over,
  };
}

function makeProject(): Project {
  return {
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
}

test("ConversationView, LiveActivity, and useRunHead stay render-isolated across streaming deltas", async () => {
  const dom = installDom();
  try {
    let onEventCb: ((e: BridgeEvent) => void) | null = null;
    let onOpenCb: (() => void) | null = null;
    const project = makeProject();
    const initialMessages: Message[] = [
      { id: 1, agent_id: "orch", role: "user", content: [{ type: "text", text: "Hello" }], created_at: "2026-12-05T00:00:00Z" },
    ];

    const bridge = {
      health: async () => ({ ok: true, version: "1.0.0" }),
      getConfig: async () => ({}) as Awaited<ReturnType<Bridge["getConfig"]>>,
      listProjects: async () => [],
      getProject: async () => project,
      listAgents: async () => [makeAgent("orch"), makeAgent("sub1", { parent_id: "orch", role: "Researcher" })],
      listNotes: async () => [],
      listSessions: async () => [],
      listApprovals: async () => [],
      listInputs: async () => [],
      getTranscript: async () => ({ messages: initialMessages, compactions: [] }),
      subscribe: (_pid: string, handlers: { onEvent(e: BridgeEvent): void; onOpen?(): void }) => {
        onEventCb = handlers.onEvent;
        onOpenCb = handlers.onOpen ?? null;
        return () => {
          onEventCb = null;
          onOpenCb = null;
        };
      },
    } as unknown as Bridge;

    let convBodyRenders = 0;
    let activityLineCommits = 0;
    let runHeadRenders = 0;
    let projectProviderRenders = 0;

    const RunHeadSpy = memo(function RunHeadSpy() {
      const { state } = useProject();
      runHeadRenders += 1;
      const head = useRunHead(state.agents.sub1, { name: "Researcher" });
      return createElement("span", null, head.title);
    });

    const ProjectConsumer = memo(function ProjectConsumer() {
      useProject();
      projectProviderRenders += 1;
      return null;
    });

    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        const tree = createElement(AppProvider, {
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
              createElement(
                ChatSlotsProvider,
                {
                  value: {
                    approvals: () => {
                      convBodyRenders += 1;
                      return null;
                    },
                  },
                },
                createElement(ProjectProvider, {
                  projectId: "p1",
                  children: [
                    createElement(ProjectConsumer, { key: "pc" }),
                    createElement(ConversationView, { key: "cv", agentId: "orch" }),
                    createElement(
                      Profiler,
                      {
                        key: "act",
                        id: "activity",
                        onRender: () => {
                          activityLineCommits += 1;
                        },
                      },
                      createElement(ActivityLine, { agentId: "orch", agentName: "Octo", startedAt: Date.now(), now: Date.now(), watched: true }),
                    ),
                    createElement(RunHeadSpy, { key: "rh" }),
                  ],
                }),
              ),
            ),
          ),
        });
        root.render(tree);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      await act(async () => {
        onOpenCb?.();
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      // Seed the first token/transition before counting steady-state streaming renders.
      await act(async () => {
        onEventCb?.({ type: "message.delta", seq: 1, agent_id: "orch", text: "Start " });
        onEventCb?.({ type: "message.thinking_delta", seq: 2, agent_id: "orch", text: "Plan " });
        onEventCb?.({ type: "message.delta", seq: 3, agent_id: "sub1", text: "Sub " });
        dom.flushRaf();
      });

      convBodyRenders = 0;
      activityLineCommits = 0;
      runHeadRenders = 0;
      projectProviderRenders = 0;

      // Stream 150 token/thinking deltas across main agent and sub-agent.
      for (let i = 0; i < 150; i++) {
        await act(async () => {
          onEventCb?.({ type: "message.delta", seq: 10 + i * 3, agent_id: "orch", text: `tok${i} ` });
          onEventCb?.({ type: "message.thinking_delta", seq: 11 + i * 3, agent_id: "orch", text: `th${i} ` });
          onEventCb?.({ type: "message.delta", seq: 12 + i * 3, agent_id: "sub1", text: `sub${i} ` });
          dom.flushRaf();
        });
      }

      assert.equal(projectProviderRenders, 0, "ProjectContext must not re-render on streaming deltas");
      assert.equal(convBodyRenders, 0, "ConversationBody must not re-render on steady-state streaming deltas");
      assert.equal(activityLineCommits, 0, "ActivityLine must not re-render on steady-state text/thinking deltas");
      assert.equal(runHeadRenders, 0, "RunHeadSpy must not re-render on steady-state sub-agent streaming deltas");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

test("useStickToBottom tracks streaming content height growth via ResizeObserver without parent re-renders", async () => {
  const dom = installDom();
  try {
    const refs: { scroller: InstanceType<typeof dom.FakeElement> | null; content: InstanceType<typeof dom.FakeElement> | null } = {
      scroller: null,
      content: null,
    };
    let hookRenders = 0;

    function StickHarness() {
      hookRenders += 1;
      const scroll = useStickToBottom<HTMLDivElement>([], true);
      const wrapRef = useRef<HTMLDivElement>(null);
      return createElement(
        "div",
        {
          ref: (el: HTMLDivElement | null) => {
            scroll.ref.current = el;
            refs.scroller = el as unknown as InstanceType<typeof dom.FakeElement> | null;
          },
          onScroll: scroll.onScroll,
        },
        createElement("div", {
          ref: (el: HTMLDivElement | null) => {
            wrapRef.current = el;
            refs.content = el as unknown as InstanceType<typeof dom.FakeElement> | null;
          },
        }),
      );
    }

    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(StickHarness));
      });
      assert.ok(refs.scroller && refs.content);
      assert.equal(hookRenders, 1);

      // Simulate streaming text wrapping inside contentEl without re-rendering StickHarness.
      refs.scroller.scrollHeight = 1420;
      refs.content.clientHeight = 1420;
      dom.triggerResize(refs.content);

      assert.equal(refs.scroller.scrollTop, 1420);
      assert.equal(hookRenders, 1, "ResizeObserver keeps scroll pinned at bottom without re-rendering parent");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

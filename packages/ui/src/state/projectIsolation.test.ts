import { createHttpBridge, type Agent, type Bridge, type BridgeEvent, type Project, type ProjectSession } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, memo } from "react";
import { createRoot } from "react-dom/client";
import { ActivityProvider, ActivityStore } from "./activity";
import { AppProvider, useApp } from "./app";
import { ProjectProvider, useProject } from "./project";
import { projectSnapshots } from "./projectCache";
import { useAgentActivity, useAgentHasStreaming, useAgentStreaming, useAgentThinking, useSidePending } from "./streamStore";

function installTestDom() {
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
  setProp("DocumentFragment", FakeFragment);
  setProp("Text", FakeText);
  setProp("Comment", FakeComment);
  setProp("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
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
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp("window", globalThis);

  const flushRaf = () => {
    for (const item of rafQueue.splice(0, rafQueue.length)) item.cb(performance.now());
  };
  const restore = () => {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(g, k, desc);
      else Reflect.deleteProperty(g, k);
    }
  };
  return { flushRaf, restore };
}

function makeAgent(id: string): Agent {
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
  };
}

function makeProject(): Project {
  return {
    id: "p1",
    name: "P1",
    description: "",
    instructions: "",
    folders: [],
    models: { orchestrator: "m", balanced: "m", fast: "m", deep: "m" },
    max_depth: 2,
    orchestrator_agent_id: "orch",
    status: "running",
    agent_count: 1,
    folder_count: 0,
    created_at: "2026-12-05T00:00:00Z",
    updated_at: "2026-12-05T00:00:00Z",
  };
}

function stubBridge(overrides: Partial<Bridge>): Bridge {
  return {
    ...createHttpBridge({ baseUrl: "http://127.0.0.1:1" }),
    ...overrides,
  };
}

test("ProjectProvider isolates streaming deltas from useProject() consumers and preserves snapshot across unmount", async () => {
  const dom = installTestDom();
  try {
    let onEventCb: ((e: BridgeEvent) => void) | null = null;
    let onOpenCb: (() => void) | null = null;
    const project = makeProject();
    let projectPolls = 0;

    const bridge = stubBridge({
      health: async () => ({ ok: true, version: "1.0.0" }),
      getConfig: async () => ({}) as Awaited<ReturnType<Bridge["getConfig"]>>,
      listProjects: async () => {
        projectPolls += 1;
        return [
          {
            id: "p1",
            name: `P1-${projectPolls}`,
            description: "",
            status: "running",
            agent_count: 1,
            folder_count: 0,
            created_at: "t",
            updated_at: `2026-12-05T00:00:0${projectPolls}Z`,
          },
        ] as Awaited<ReturnType<Bridge["listProjects"]>>;
      },
      getProject: async () => project,
      listAgents: async () => [makeAgent("orch")],
      listNotes: async () => [],
      listSessions: async () => [],
      listApprovals: async () => [],
      listInputs: async () => [],
      getTranscript: async () => ({ messages: [], compactions: [] }),
      subscribe: (_pid: string, handlers: { onEvent(e: BridgeEvent): void; onOpen?(): void }) => {
        onEventCb = handlers.onEvent;
        onOpenCb = handlers.onOpen ?? null;
        return () => {
          onEventCb = null;
          onOpenCb = null;
        };
      },
    });

    let nonStreamRenders = 0;
    let hasStreamRenders = 0;
    let streamText = "";
    let thinkText = "";
    let activityLabel = "";
    let sideText = "";
    const retries: (() => void)[] = [];
    const themeSetters: ((pref: "system" | "dark" | "light") => void)[] = [];
    const backdropSetters: ((pref: "vivid" | "mono" | "off") => void)[] = [];
    let refreshProjectsFn: (() => Promise<void>) | null = null;

    const NonStreaming = memo(function NonStreaming() {
      const app = useApp();
      const { project: p, state, running } = useProject();
      retries.push(app.retry);
      themeSetters.push(app.setThemePref);
      backdropSetters.push(app.setBackdropPref);
      refreshProjectsFn = app.refreshProjects;
      nonStreamRenders += 1;
      return createElement("div", null, `${p?.id ?? ""}:${running}:${state.agentOrder.length}`);
    });

    const StreamWatch = memo(function StreamWatch() {
      const has = useAgentHasStreaming("orch");
      hasStreamRenders += 1;
      return createElement("span", null, String(has));
    });

    const StreamText = memo(function StreamText() {
      streamText = useAgentStreaming("orch");
      thinkText = useAgentThinking("orch");
      activityLabel = useAgentActivity("orch")?.label ?? "";
      sideText = useSidePending()?.text ?? "";
      return createElement("span", null, streamText);
    });

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      const Tree = ({ mountProject = true }: { mountProject?: boolean }) =>
        createElement(AppProvider, {
          bridge,
          bridgeUrl: "http://127.0.0.1:8790",
          shell: "web",
          demo: false,
          children: createElement(ActivityProvider, {
            children: mountProject
              ? createElement(ProjectProvider, {
                  projectId: "p1",
                  children: createElement("div", null, createElement(NonStreaming), createElement(StreamWatch), createElement(StreamText)),
                })
              : null,
          }),
        });

      await act(async () => {
        root.render(createElement(Tree));
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        onOpenCb?.();
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });

      // AppProvider callback stability across refreshProjects.
      const prevRetryCount = retries.length;
      await act(async () => {
        await refreshProjectsFn?.();
      });
      assert.ok(retries.length > prevRetryCount);
      assert.equal(retries[0], retries[retries.length - 1]);
      assert.equal(themeSetters[0], themeSetters[themeSetters.length - 1]);
      assert.equal(backdropSetters[0], backdropSetters[backdropSetters.length - 1]);

      // 200 streaming deltas must produce 0 re-renders on NonStreaming and 1 transition on StreamWatch.
      nonStreamRenders = 0;
      hasStreamRenders = 0;
      for (let i = 0; i < 200; i++) {
        await act(async () => {
          onEventCb?.({ type: "message.delta", seq: i + 1, agent_id: "orch", text: `d${i} ` });
          onEventCb?.({ type: "message.thinking_delta", seq: 1000 + i, agent_id: "orch", text: "t" });
          onEventCb?.({ type: "agent.activity", seq: 2000 + i, agent_id: "orch", kind: "text", label: "Writing" });
          onEventCb?.({ type: "side.delta", seq: 3000 + i, side_id: "s1", text: "s" });
          dom.flushRaf();
        });
      }

      assert.equal(nonStreamRenders, 0);
      assert.equal(hasStreamRenders, 1);
      assert.equal(streamText.startsWith("d0 d1 "), true);
      assert.equal(streamText.endsWith("d199 "), true);
      assert.equal(thinkText.length, 200);
      assert.equal(activityLabel, "Writing");
      assert.equal(sideText.length, 200);

      // Unmount mid-stream flushes streamStore into snapshot; remount hydrates immediately.
      await act(async () => {
        root.render(createElement(Tree, { mountProject: false }));
      });
      const snap = projectSnapshots(bridge).get("p1");
      assert.ok(snap?.state.streaming.orch?.endsWith("d199 "));
      assert.equal(snap?.state.side.pending?.text.length, 200);

      streamText = "";
      await act(async () => {
        root.render(createElement(Tree, { mountProject: true }));
      });
      assert.equal(streamText.endsWith("d199 "), true);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

test("ActivityStore scopes agent vs session notifications and ignores no-op live updates", () => {
  const bridge = stubBridge({
    listAgents: async () => [],
  });
  const store = new ActivityStore(bridge);
  let allCalls = 0;
  let agentCalls = 0;
  let sessionCalls = 0;

  store.subscribe(() => (allCalls += 1));
  store.subscribeAgents(() => (agentCalls += 1));
  store.subscribeSessions(() => (sessionCalls += 1));

  // Clearing absent entries emits nothing.
  store.setLiveAgents("p1", null);
  store.setLiveSessions("p1", null);
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [0, 0, 0]);

  const a1 = makeAgent("a1");
  const agents = [a1];
  store.setLiveAgents("p1", agents);
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [1, 1, 0]);

  // Identical agent array elements do not re-notify.
  store.setLiveAgents("p1", [a1]);
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [1, 1, 0]);

  const s1: ProjectSession = {
    id: "s1",
    kind: "main",
    title: "S1",
    state: "idle",
    model: "m",
    started_at: "t",
    last_activity_at: "t",
    exchanges: 0,
    children: 0,
    current: true,
    default: true,
    archived: false,
    can_message: true,
  };
  store.setLiveSessions("p1", [s1]);
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [2, 1, 1]);

  // Identical session array elements do not re-notify.
  store.setLiveSessions("p1", [s1]);
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [2, 1, 1]);

  store.refreshSessions();
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [3, 1, 2]);

  store.invalidate("p1");
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [4, 1, 2]);

  store.setLiveAgents("p1", null);
  store.setLiveSessions("p1", null);
  assert.deepEqual([allCalls, agentCalls, sessionCalls], [6, 2, 3]);
});

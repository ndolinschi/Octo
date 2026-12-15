import type { Agent, Bridge, BridgeEvent, Message, Project, TurnChanges as TurnChangeList } from "@octo/agent-client";
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { act, createElement, memo, Profiler, useState } from "react";
import { createRoot } from "react-dom/client";
import { ActivityProvider } from "../../state/activity";
import { AppProvider } from "../../state/app";
import { ChatSlotsProvider } from "../../state/chatSlots";
import { FileIndexStoreContextProvider, type FileIndexStore } from "../../state/code";
import { NavProvider } from "../../state/nav";
import { ProjectEnvContextProvider, ProjectProvider } from "../../state/project";
import { WorkspaceActionsContextProvider, WorkspaceContextProvider, type WorkspaceActions } from "../../state/workspace/WorkspaceProvider";

const CSS_HOOK =
  "data:text/javascript," +
  encodeURIComponent(
    'export async function load(u,c,n){if(u.endsWith(".css"))return{format:"module",source:"export default {};",shortCircuit:true};return n(u,c);}',
  );
register(CSS_HOOK, import.meta.url);

const { ProjectContextProvider: DynamicProjectContextProvider } = await import("../../state/project");
const { default: ProjectPreload } = await import("../../state/projectPreload");
const { InlineCode } = await import("../shared/FileLink");
const { TurnChanges } = await import("./TurnChanges");
const { Composer } = await import("./Composer");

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
    "HTMLButtonElement",
    "HTMLFormElement",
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

  class FakeNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: FakeDocument | null = null;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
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
    appendChild(child: FakeNode) {
      child.parentNode?.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: FakeNode, before: FakeNode | null) {
      if (!before) return this.appendChild(child);
      child.parentNode?.removeChild(child);
      const idx = this.childNodes.indexOf(before);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(other: FakeNode | null): boolean {
      for (let cur = other; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() {
      return true;
    }
  }

  class FakeElement extends FakeNode {
    tagName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    value = "";
    selectionStart = 0;
    selectionEnd = 0;
    scrollTop = 0;
    scrollHeight = 22;
    clientHeight = 22;
    clientWidth = 400;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
    }
    readonly namespaceURI = "http://www.w3.org/1999/xhtml";
    setAttribute(k: string, v: string) {
      this.attributes.set(k, v);
    }
    getAttribute(k: string) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k: string) {
      this.attributes.delete(k);
    }
    hasAttribute(k: string) {
      return this.attributes.has(k);
    }
    get className() {
      return this.attributes.get("class") ?? "";
    }
    set className(v: string) {
      this.attributes.set("class", v);
    }
    get textContent() {
      return this.childNodes.map((c) => ("data" in c ? (c as { data: string }).data : "")).join("");
    }
    set textContent(v: string) {
      this.childNodes = v ? [new FakeText(v)] : [];
    }
    focus() {}
    setSelectionRange() {}
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }

  class FakeText extends FakeNode {
    data: string;
    constructor(data: string) {
      super(3, "#text");
      this.data = data;
    }
  }

  class FakeDocument extends FakeNode {
    body = new FakeElement("body");
    documentElement = new FakeElement("html");
    activeElement: FakeNode | null = null;
    constructor() {
      super(9, "#document");
      this.body.ownerDocument = this;
      this.documentElement.ownerDocument = this;
    }
    createElement(tag: string) {
      const el = new FakeElement(tag);
      el.ownerDocument = this;
      return el;
    }
    createElementNS(_ns: string, tag: string) {
      return this.createElement(tag);
    }
    createTextNode(text: string) {
      const t = new FakeText(text);
      t.ownerDocument = this;
      return t;
    }
    createComment() {
      const c = new FakeNode(8, "#comment");
      c.ownerDocument = this;
      return c;
    }
    getSelection() {
      return null;
    }
  }

  const doc = new FakeDocument();
  const storage = new Map<string, string>();
  const fakeStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };
  const fakeWin = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getComputedStyle: () => ({ lineHeight: "22px", minHeight: "22px", maxHeight: "220px" }),
    location: { hash: "" },
    sessionStorage: fakeStorage,
    localStorage: fakeStorage,
    document: doc,
    HTMLIFrameElement: FakeElement,
  };
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  let nextRafId = 1;
  Object.assign(g, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: doc,
    Node: FakeNode,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLTextAreaElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLButtonElement: FakeElement,
    HTMLFormElement: FakeElement,
    HTMLIFrameElement: FakeElement,
    DocumentFragment: FakeNode,
    Text: FakeText,
    Comment: FakeNode,
    localStorage: fakeStorage,
    sessionStorage: fakeStorage,
    matchMedia: fakeWin.matchMedia,
    requestAnimationFrame: (cb: (ts: number) => void) => {
      const id = nextRafId++;
      const t = setTimeout(() => {
        rafTimers.delete(id);
        cb(performance.now());
      }, 0);
      rafTimers.set(id, t);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      const t = rafTimers.get(id);
      if (t) {
        clearTimeout(t);
        rafTimers.delete(id);
      }
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: fakeWin.getComputedStyle,
    CSS: { supports: () => true },
    addEventListener: () => {},
    removeEventListener: () => {},
    window: fakeWin,
  });

  return {
    doc,
    restore() {
      for (const k of keys) {
        const prev = saved.get(k);
        if (prev) Object.defineProperty(g, k, prev);
        else Reflect.deleteProperty(g, k);
      }
    },
  };
}

test("ProjectPreload avoids duplicate SSE subscriptions and skips mount syncAll when handoff is fresh", async () => {
  const dom = installDom();
  try {
    const project: Project = {
      id: "p_preload",
      name: "Preload",
      description: "",
      instructions: "",
      status: "idle",
      folders: [{ id: "f1", label: "app", path: "/repo" }],
      orchestrator_agent_id: "orch",
      models: { orchestrator: "claude-sonnet-4-6", fast: "claude-sonnet-4-6", balanced: "claude-sonnet-4-6", deep: "claude-sonnet-4-6" },
      max_depth: 2,
      agent_count: 1,
      folder_count: 1,
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
    };
    const agent: Agent = {
      id: "orch",
      project_id: "p_preload",
      parent_id: null,
      depth: 0,
      spawn_tool_use_id: null,
      role: "orchestrator",
      title: "orch",
      task: "",
      status: "idle",
      model: "claude-sonnet-4-6",
      tier: null,
      created_at: "2026-12-14T10:00:00Z",
      started_at: "2026-12-14T10:00:00Z",
      finished_at: null,
      input_tokens: 0,
      output_tokens: 0,
      result: null,
      error: null,
      session_id: "ses_1",
    };
    const msg: Message = {
      id: 1,
      agent_id: "orch",
      role: "user",
      content: [{ type: "text", text: "hi" }],
      created_at: "2026-12-14T10:00:00Z",
      session_id: "ses_1",
    };

    let subscribeCalls = 0;
    let getProjectCalls = 0;
    let shown = false;

    const bridge = {
      listProjects: async () => [],
      getConfig: async () => ({}) as never,
      getProviders: async () => ({ providers: [], models: [] }) as never,
      getHealth: async () => ({ ok: true }) as never,
      getProject: async () => {
        getProjectCalls += 1;
        return project;
      },
      listAgents: async () => [agent],
      listNotes: async () => [],
      listSessions: async () => [],
      listApprovals: async () => [],
      listInputs: async () => [],
      listChanges: async () => [],
      // Intentionally slow folder listing: ProjectPreload must call onShow without blocking on listFiles.
      listFiles: () => new Promise(() => {}),
      getTranscript: async () => ({ messages: [msg], compactions: [] }),
      subscribe: () => {
        subscribeCalls += 1;
        return () => {};
      },
    } as unknown as Bridge;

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
              NavProvider,
              null,
              createElement(
                ActivityProvider,
                null,
                createElement(ProjectPreload, {
                  target: { projectId: "p_preload", agentId: null, sessionId: null },
                  onLate: () => {},
                  onShow: () => {
                    shown = true;
                  },
                }),
              ),
            ),
          }),
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      assert.equal(shown, true, "onShow completes without waiting on hanging listFiles walk");
      assert.equal(subscribeCalls, 0, "ProjectPreload opens zero SSE subscriptions");
      assert.equal(getProjectCalls, 1);

      await act(async () => {
        root.render(
          createElement(AppProvider, {
            bridge,
            bridgeUrl: "http://127.0.0.1:8790",
            shell: "web",
            demo: false,
            children: createElement(
              NavProvider,
              null,
              createElement(ActivityProvider, null, createElement(ProjectProvider, { projectId: "p_preload", children: createElement("div") })),
            ),
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });

      assert.equal(subscribeCalls, 1, "ProjectProvider opens exactly one SSE subscription");
      assert.equal(getProjectCalls, 1, "Fresh preload snapshot skips redundant mount syncAll()");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

test("InlineCode short-circuits non-path code and isolates path links from unrelated Workspace updates", async () => {
  const dom = installDom();
  try {
    let plainRenders = 0;
    let pathRenders = 0;

    const PlainCode = memo(function PlainCode() {
      plainRenders += 1;
      return createElement(InlineCode, null, "not_a_path");
    });
    const PathCode = memo(function PathCode() {
      pathRenders += 1;
      return createElement(InlineCode, null, "src/app.ts");
    });

    const listeners = new Set<() => void>();
    let snap = {
      workspaceId: undefined,
      status: "done" as const,
      files: [{ folder: "app", path: "src/app.ts" }],
      locate: () => null,
      foldersCount: 1,
      openFile: () => {},
      indexFiles: () => {},
    };
    const fileIndexStore: FileIndexStore = {
      get: () => snap,
      set: (next) => {
        snap = next as typeof snap;
        for (const l of listeners) l();
      },
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    const wsActions: WorkspaceActions = {
      projectId: "p1",
      toolEnabled: () => true,
      openTool: () => {},
      openIn: () => {},
      openAgent: () => {},
      focusChat: () => {},
      openBrowser: () => "tool:browser" as never,
      openTerminal: () => "tool:terminal" as never,
      openPlan: () => {},
    };

    let setTabTick!: (n: number) => void;
    function Harness() {
      const [tick, setTick] = useState(0);
      setTabTick = setTick;
      return createElement(
        WorkspaceActionsContextProvider,
        { value: wsActions },
        createElement(
          WorkspaceContextProvider,
          { value: { tick } as never },
          createElement(
            FileIndexStoreContextProvider,
            { value: fileIndexStore },
            createElement("div", null, createElement(PlainCode), createElement(PathCode)),
          ),
        ),
      );
    }

    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Harness));
      });
      assert.equal(plainRenders, 1);
      assert.equal(pathRenders, 1);
      plainRenders = 0;
      pathRenders = 0;

      // Volatile WorkspaceContext tick must not re-render either InlineCode leaf.
      await act(async () => {
        setTabTick(1);
        setTabTick(2);
      });
      assert.equal(plainRenders, 0);
      assert.equal(pathRenders, 0);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

test("TurnChanges shares one listChanges fetch across N turns and skips unaffected turns on reload", async () => {
  const dom = installDom();
  try {
    let turns: TurnChangeList[] = [
      {
        turn_id: 1,
        session_id: "s1",
        added: 1,
        removed: 0,
        files: [
          {
            turn_id: 1,
            folder: "app",
            path: "a.ts",
            kind: "modified",
            added: 1,
            removed: 0,
            note: "",
            source: "write_file",
            created_at: "t",
            change_ids: [1],
            agent_ids: [],
          },
        ],
      },
      {
        turn_id: 2,
        session_id: "s1",
        added: 2,
        removed: 0,
        files: [
          {
            turn_id: 2,
            folder: "app",
            path: "b.ts",
            kind: "modified",
            added: 2,
            removed: 0,
            note: "",
            source: "write_file",
            created_at: "t",
            change_ids: [2],
            agent_ids: [],
          },
        ],
      },
    ];
    let listChangesCalls = 0;
    const listeners = new Set<(e: BridgeEvent) => void>();
    const env = {
      projectId: "p_turns",
      bridge: {
        listChanges: async () => {
          listChangesCalls += 1;
          return turns.map((t) => ({ ...t, files: t.files.map((f) => ({ ...f, change_ids: [...f.change_ids], agent_ids: [...f.agent_ids] })) }));
        },
      } as unknown as Bridge,
      onEvent: (l: (e: BridgeEvent) => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      reload: async () => {},
    };

    const fileIndexStore: FileIndexStore = {
      get: () => ({ workspaceId: undefined, status: "done", files: [], locate: () => null, foldersCount: 1, openFile: () => {}, indexFiles: () => {} }),
      set: () => {},
      subscribe: () => () => {},
    };

    let t1Commits = 0;
    let t2Commits = 0;

    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(
            ProjectEnvContextProvider,
            { value: env },
            createElement(
              FileIndexStoreContextProvider,
              { value: fileIndexStore },
              createElement(
                "div",
                null,
                createElement(Profiler, { id: "t1", onRender: () => (t1Commits += 1) }, createElement(TurnChanges, { turnId: 1 })),
                createElement(Profiler, { id: "t2", onRender: () => (t2Commits += 1) }, createElement(TurnChanges, { turnId: 2 })),
              ),
            ),
          ),
        );
        await new Promise((r) => setTimeout(r, 15));
      });
      assert.equal(listChangesCalls, 1, "N mounted TurnChanges share one initial listChanges call");
      assert.equal(listeners.size, 1, "N mounted TurnChanges share one change.recorded listener");
      t1Commits = 0;
      t2Commits = 0;

      const turn1 = turns[0];
      assert.ok(turn1);
      // Update only turn 2.
      turns = [
        turn1,
        {
          turn_id: 2,
          session_id: "s1",
          added: 5,
          removed: 0,
          files: [
            {
              turn_id: 2,
              folder: "app",
              path: "b2.ts",
              kind: "modified",
              added: 5,
              removed: 0,
              note: "",
              source: "write_file",
              created_at: "t",
              change_ids: [3],
              agent_ids: [],
            },
          ],
        },
      ];
      await act(async () => {
        for (const l of listeners) l({ type: "change.recorded", seq: 1, turn_id: 2, change: {} as never });
        await new Promise((r) => setTimeout(r, 15));
      });
      assert.equal(listChangesCalls, 2);
      assert.equal(t1Commits, 0, "turn 1 does not re-render when only turn 2 changed");
      assert.ok(t2Commits >= 1, "turn 2 updates when its own changes update");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

test("Composer typing after first character does not re-render outer ComposerView", async () => {
  const dom = installDom();
  try {
    let slotRenders = 0;
    const findTextarea = (node: unknown): { value: string; selectionStart: number; [k: string]: unknown } | null => {
      if (!node || typeof node !== "object") return null;
      const el = node as { tagName?: string; childNodes?: unknown[] };
      if (el.tagName === "TEXTAREA") return el as unknown as { value: string; selectionStart: number; [k: string]: unknown };
      for (const c of el.childNodes ?? []) {
        const hit = findTextarea(c);
        if (hit) return hit;
      }
      return null;
    };
    const triggerChange = (ta: { value: string; selectionStart: number; [k: string]: unknown }, next: string) => {
      ta.value = next;
      ta.selectionStart = next.length;
      const propsKey = Object.keys(ta).find((k) => k.startsWith("__reactProps$"));
      assert.ok(propsKey, "expected React props handle on textarea");
      const handlers = ta[propsKey] as { onChange?: (e: unknown) => void };
      handlers.onChange?.({ target: ta, currentTarget: ta });
    };

    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    const bridge = {
      listProjects: async () => [],
      getConfig: async () => ({}) as never,
      getProviders: async () => ({ providers: [], models: [] }) as never,
      getHealth: async () => ({ ok: true }) as never,
    } as unknown as Bridge;
    try {
      await act(async () => {
        root.render(
          createElement(AppProvider, {
            bridge,
            bridgeUrl: "http://127.0.0.1:8790",
            shell: "web",
            demo: false,
            children: createElement(
              NavProvider,
              null,
              createElement(
                ActivityProvider,
                null,
                createElement(
                  DynamicProjectContextProvider,
                  {
                    value: {
                      projectId: "p1",
                      project: null,
                      state: { agents: {}, agentOrder: [], sessions: { list: [], defaultId: null, currentId: null } },
                      onEvent: () => () => {},
                    } as never,
                  },
                  createElement(
                    ChatSlotsProvider,
                    {
                      value: {
                        queue: () => {
                          slotRenders += 1;
                          return null;
                        },
                      },
                    },
                    createElement(Composer, {
                      running: false,
                      disabledReason: null,
                      folders: [],
                      model: null,
                      tier: null,
                      context: { used: null, size: null },
                      recentRequests: [],
                      onSend: async () => {},
                      onCancel: async () => {},
                      queue: { items: [], add: () => {}, remove: () => {} },
                    }),
                  ),
                ),
              ),
            ),
          }),
        );
      });

      const ta = findTextarea(container);
      assert.ok(ta, "expected textarea rendered");
      const afterMount = slotRenders;

      // First char flips hasText false -> true (1 outer ComposerView update).
      await act(async () => {
        triggerChange(ta, "h");
      });
      assert.equal(slotRenders, afterMount + 1);
      const afterFirstChar = slotRenders;

      // Subsequent chars must NOT re-render ComposerView / toolbar / queue slot.
      for (const word of ["he", "hel", "hell", "hello", "hello world"]) {
        await act(async () => {
          triggerChange(ta, word);
        });
      }
      assert.equal(slotRenders, afterFirstChar, "steady-state typing must not re-render ComposerView");
      assert.equal(ta.value, "hello world");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

import { createHttpBridge, type Bridge, type ExtensionRecord, type ExtensionsApi, type PluginEventEnvelope } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AppContextProvider, type Health } from "../../state/app";
import { HostProvider } from "../../state/host";
import { NavProvider, useNav, type WorkspaceApi } from "../../state/nav";
import { unregisterPluginSlots } from "../../state/pluginSlots";
import { unregisterPluginPanels } from "../../state/pluginTabs";
import { clearToasts, getToastsSnapshot } from "../../state/toasts";
import type { PluginContext, PluginWorkspaceSnapshot } from "./hostSdk";
import { PluginRuntimeHost } from "./PluginRuntimeHost";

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
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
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
    addEventListener() {}
    removeEventListener() {}
  }
  class FakeDocument extends FakeNode {
    documentElement: FakeElement;
    head: FakeElement;
    body: FakeElement;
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
  setProp("requestAnimationFrame", (cb: (ts: number) => void) => setTimeout(() => cb(Date.now()), 0));
  setProp("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp("window", globalThis);

  return () => {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(g, k, desc);
      else Reflect.deleteProperty(g, k);
    }
  };
}

function makeExtension(id = "octo.host.test"): ExtensionRecord {
  return {
    id,
    name: "Host Test Plugin",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions: ["ui:panel", "ui:toast"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id,
      name: "Host Test Plugin",
      version: "1.0.0",
      permissions: ["ui:panel", "ui:toast"],
      frontend: { entry: "frontend/index.js" },
    },
    config: {},
    installedAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
  };
}

test("PluginRuntimeHost tracks resolved Nav workspace snapshot, survives offline dips without tearing down plugins, and exits Settings on openPanel", async () => {
  const restoreDom = installTestDom();
  clearToasts();
  unregisterPluginSlots("octo.host.test");
  unregisterPluginPanels("octo.host.test");

  try {
    const navHolder: { current: ReturnType<typeof useNav> | null } = { current: null };
    let listCalls = 0;
    let activateCalls = 0;
    let deactivateCalls = 0;
    const sdkHolder: { current: PluginContext | null } = { current: null };
    const observedSnapshots: PluginWorkspaceSnapshot[] = [];

    const extensions: ExtensionsApi = {
      list: async () => {
        listCalls += 1;
        return [makeExtension()];
      },
      get: async () => makeExtension(),
      installZip: async () => makeExtension(),
      enable: async () => makeExtension(),
      disable: async () => makeExtension(),
      uninstall: async () => ({ deleted: true, id: "octo.host.test" }),
      getConfig: async () => ({ config: {} }),
      setConfig: async (_id, config) => ({ ...makeExtension(), config }),
      fetchAssetText: async () => "export function activate() {}",
      callRpc: async <T = unknown>() => ({}) as T,
      emitEvent: async (id, input) => ({
        eventId: "e1",
        seq: 1,
        type: input.type as `ext.${string}`,
        source: `plugin:${id}`,
        timestamp: "2026-12-08T00:00:00Z",
        payload: input.payload,
      }),
      subscribeEvents: (_onEvent: (ev: PluginEventEnvelope) => void) => () => undefined,
    };

    const bridge: Bridge = {
      ...createHttpBridge({ baseUrl: "http://127.0.0.1:1" }),
      extensions,
    };

    function NavProbe() {
      navHolder.current = useNav();
      return null;
    }

    function Harness({ projectId, sessionId, health }: { projectId: string | null; sessionId: string | null; health: Health }) {
      return createElement(
        HostProvider,
        { value: {} },
        createElement(
          AppContextProvider,
          {
            value: {
              bridge,
              bridgeUrl: "http://127.0.0.1:8790",
              shell: "desktop",
              demo: false,
              health,
              cause: null,
              probe: () => undefined,
              version: "0.2.0",
              routerVersion: null,
              projects: [],
              config: null,
              retry: () => undefined,
              refreshProjects: async () => undefined,
              refreshConfig: async () => undefined,
              theme: "dark",
              themePref: "dark",
              canChooseTheme: true,
              setThemePref: () => undefined,
              backdrop: "off",
              backdropPref: "off",
              setBackdropPref: () => undefined,
            },
          },
          createElement(
            NavProvider,
            null,
            createElement(NavProbe),
            createElement(PluginRuntimeHost, {
              projectId,
              sessionId,
              theme: "dark",
              health,
              loaderOverrides: {
                createBlobUrl: () => "blob:host-test",
                revokeBlobUrl: () => undefined,
                injectStyle: () => () => undefined,
                importModule: async () => ({
                  activate(sdk: PluginContext) {
                    activateCalls += 1;
                    sdkHolder.current = sdk;
                    sdk.workspace.subscribe((snap) => observedSnapshots.push(snap));
                  },
                  deactivate() {
                    deactivateCalls += 1;
                  },
                }),
              },
            }),
          ),
        ),
      );
    }

    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(createElement(Harness, { projectId: "prj_url", sessionId: null, health: "online" }));
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      assert.equal(activateCalls, 1);
      assert.equal(listCalls, 1);
      const navApi = navHolder.current;
      const sdk = sdkHolder.current;
      assert.ok(navApi);
      assert.ok(sdk);
      assert.deepEqual(sdk.workspace.getSnapshot(), {
        projectId: "prj_url",
        sessionId: null,
        theme: "dark",
        health: "online",
      });

      // Resolved default session from WorkspaceProvider overrides null URL sessionId, including for __bots__.
      await act(async () => {
        navApi.setWorkspaceSnapshot({ projectId: "prj_url", sessionId: "ses_default" });
      });
      assert.deepEqual(sdk.workspace.getSnapshot(), {
        projectId: "prj_url",
        sessionId: "ses_default",
        theme: "dark",
        health: "online",
      });

      await act(async () => {
        navApi.setWorkspaceSnapshot({ projectId: "__bots__", sessionId: "ses_bot_1" });
      });
      assert.deepEqual(sdk.workspace.getSnapshot(), {
        projectId: "__bots__",
        sessionId: "ses_bot_1",
        theme: "dark",
        health: "online",
      });

      // Brief offline dip updates health snapshot without disposing plugin, and recovery re-syncs.
      await act(async () => {
        root.render(createElement(Harness, { projectId: "prj_url", sessionId: null, health: "offline" }));
      });
      assert.equal(deactivateCalls, 0, "offline dip must not destroy loaded plugin");
      assert.equal(sdk.workspace.getSnapshot().health, "offline");
      assert.equal(observedSnapshots.at(-1)?.health, "offline");

      await act(async () => {
        root.render(createElement(Harness, { projectId: "prj_url", sessionId: null, health: "online" }));
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      assert.equal(deactivateCalls, 0);
      assert.equal(activateCalls, 1, "plugin stays active across offline/online without re-activating");
      assert.equal(listCalls, 2, "recovery to online triggers runtime re-sync");
      assert.equal(sdk.workspace.getSnapshot().health, "online");

      // openPanel while workspace is mounted & Settings is open opens plugin panel and exits Settings.
      const opened: string[] = [];
      let closeCalls = 0;
      const wsStub: WorkspaceApi = {
        openAgent: () => undefined,
        focusChat: () => undefined,
        openTool: () => undefined,
        openSession: () => undefined,
        openPlugin: (pid, vid) => opened.push(`${pid}:${vid}`),
        current: () => ({
          layout: { groups: [], focused: "" },
          narrow: false,
          openTool: () => undefined,
          openPicker: () => undefined,
          canMoveToOtherSide: () => false,
          moveToOtherSide: () => undefined,
          canSplitRight: () => false,
          splitRight: () => undefined,
          requestClose: () => undefined,
          closeOthers: () => undefined,
          equalize: () => undefined,
          activate: () => undefined,
        }),
      };
      navApi.setWorkspace(wsStub);
      navApi.setCloseSettings(() => {
        closeCalls += 1;
        return true;
      });
      sdk.ui.openPanel("inspector");
      assert.deepEqual(opened, ["octo.host.test:inspector"]);
      assert.equal(closeCalls, 1);

      // openPanel while workspace is unmounted under Settings queues panel request and exits Settings to workspace.
      navApi.setWorkspace(null);
      sdk.ui.openPanel("queued-view");
      assert.equal(closeCalls, 2);
      assert.deepEqual(navApi.takePendingPluginPanel(), { pluginId: "octo.host.test", viewId: "queued-view" });

      // openPanel with no workspace and no Settings workspace target shows toast instead of dropping pending request.
      navApi.setCloseSettings(null);
      sdk.ui.openPanel("nowhere");
      assert.equal(navApi.takePendingPluginPanel(), null);
      assert.equal(getToastsSnapshot().length, 1);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
    assert.equal(deactivateCalls, 1, "unmounting runtime host deactivates plugin");
  } finally {
    clearToasts();
    restoreDom();
  }
});

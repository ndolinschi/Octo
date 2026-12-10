import type { Bridge, ExtensionRecord } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppContextProvider } from "../../state/app";
import { publishPluginBusEvent, publishPluginBusReconnect, registerPluginRuntimeBridge } from "../../state/pluginRuntimeBus";
import { registerSlotContribution, unregisterPluginSlots } from "../../state/pluginSlots";
import { PluginRow } from "./PluginParts";
import { PluginsSection } from "./PluginsSection";

function renderWithApp(bridge: Partial<Bridge>, health: "checking" | "online" | "offline" = "online"): string {
  return renderToStaticMarkup(
    createElement(
      AppContextProvider,
      {
        value: {
          bridge: bridge as Bridge,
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
      createElement(PluginsSection),
    ),
  );
}

test("PluginsSection shows notice when bridge lacks extensions API", () => {
  const html = renderWithApp({});
  assert.match(html, /Runtime plugins require a compatible service/);
});

test("PluginsSection renders install dropzone, offline fallback, and settings.plugin slot", () => {
  unregisterPluginSlots("p.settings.test");
  const unsub = registerSlotContribution({
    pluginId: "p.settings.test",
    slot: "settings.plugin",
    id: "extra",
    render: () => createElement("div", { "data-custom-settings-slot": "true" }, "Extra plugin settings"),
  });

  try {
    const html = renderWithApp(
      {
        extensions: {
          list: async () => [],
          get: async () => {
            throw new Error("unused");
          },
          installZip: async () => {
            throw new Error("unused");
          },
          enable: async () => {
            throw new Error("unused");
          },
          disable: async () => {
            throw new Error("unused");
          },
          uninstall: async () => ({ deleted: true, id: "" }),
          getConfig: async () => ({ config: {} }),
          setConfig: async () => {
            throw new Error("unused");
          },
          fetchAssetText: async () => "",
          callRpc: async <T = unknown>() => ({}) as T,
          emitEvent: async () => {
            throw new Error("unused");
          },
          subscribeEvents: () => () => undefined,
        },
      },
      "offline",
    );

    assert.match(html, /Drop a plugin \.zip bundle here/);
    assert.match(html, /Install \.zip/);
    assert.match(html, /Couldn&#x27;t load plugins/);
    assert.match(html, /Extra plugin settings/);
  } finally {
    unsub();
  }
});

test("PluginRow renders metadata, permission chips, error notice, and inline schema config form", () => {
  const record: ExtensionRecord = {
    id: "octo.turn-auditor",
    name: "Turn Auditor",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    description: "Audits turns and redacts secrets.",
    status: "error",
    enabled: false,
    permissions: ["ui:slots", "rpc:handle"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id: "octo.turn-auditor",
      name: "Turn Auditor",
      version: "1.0.0",
      permissions: ["ui:slots", "rpc:handle"],
      backend: { runtime: "process", command: "node", configSchema: "backend/config.schema.json" },
      frontend: { entry: "frontend/index.js", slots: ["header.actions"] },
    },
    config: { tagPrompt: true },
    configSchema: {
      type: "object",
      properties: {
        tagPrompt: { type: "boolean", title: "Tag System Prompt", default: true },
      },
    },
    installedAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    lastError: "Worker exited unexpectedly",
  };

  const html = renderToStaticMarkup(
    createElement(PluginRow, {
      record,
      configuring: true,
      configSession: { plugin: record, config: record.config, schema: record.configSchema, revision: 1 },
      onToggle: async () => undefined,
      onOpenConfigure: async () => undefined,
      onCloseConfigure: () => undefined,
      onSaveConfig: async () => undefined,
      onRequestUninstall: () => undefined,
    }),
  );

  assert.match(html, /Turn Auditor/);
  assert.match(html, /v1\.0\.0/);
  assert.match(html, /Error/);
  assert.match(html, /ui:slots/);
  assert.match(html, /rpc:handle/);
  assert.match(html, /Worker exited unexpectedly/);
  assert.match(html, /Tag System Prompt/);
  assert.match(html, /Save configuration/);
  assert.match(html, /Uninstall/);

  const disabledHtml = renderToStaticMarkup(
    createElement(PluginRow, {
      record,
      disabled: true,
      configuring: false,
      configSession: null,
      onToggle: async () => undefined,
      onOpenConfigure: async () => undefined,
      onCloseConfigure: () => undefined,
      onSaveConfig: async () => undefined,
      onRequestUninstall: () => undefined,
    }),
  );
  // Configure button, Switch, and Uninstall button must all carry disabled="".
  assert.equal((disabledHtml.match(/\bdisabled=""/g) ?? []).length, 3);
});

test("PluginRow renders validationErrors and frontend activation errors as Error status instead of Active", () => {
  const record: ExtensionRecord = {
    id: "octo.missing-perms",
    name: "Missing Perms",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions: ["ui:slots"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id: "octo.missing-perms",
      name: "Missing Perms",
      version: "1.0.0",
      permissions: ["ui:slots"],
      modes: [{ id: "rev", name: "Reviewer", baseMode: "plan" }],
      tools: [{ name: "stats", description: "Return stats" }],
    },
    config: {},
    installedAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    validationErrors: ['Missing permission "events:subscribe" required by subscribedEvents'],
  };

  const html = renderToStaticMarkup(
    createElement(PluginRow, {
      record,
      configuring: false,
      configSession: null,
      onToggle: async () => undefined,
      onOpenConfigure: async () => undefined,
      onCloseConfigure: () => undefined,
      onSaveConfig: async () => undefined,
      onRequestUninstall: () => undefined,
    }),
  );

  assert.match(html, /Error/);
  assert.doesNotMatch(html, />Active</);
  assert.match(html, /Permission validation failed/);
  assert.match(html, /events:subscribe/);
  assert.match(html, /1 mod/);
  assert.match(html, /1 tool/);
});

test("PluginDropzone ignores dragover and drop when disabled, and PluginsSection refreshes list on SSE reconnect", async () => {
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
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    set textContent(v: string) {
      this._text = v;
    }
    get textContent(): string {
      return this._text;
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
    listeners = new Map<string, ((ev: unknown) => void)[]>();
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
    addEventListener(type: string, cb: (ev: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, cb: (ev: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(
        type,
        list.filter((fn) => fn !== cb),
      );
    }
    dispatch(type: string, ev: unknown) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    }
  }
  class FakeDocument extends FakeNode {
    documentElement = new FakeElement("html");
    head = new FakeElement("head");
    body = new FakeElement("body");
    activeElement: FakeNode | null = null;
    defaultView: unknown = globalThis;
    constructor() {
      super(9, "#document");
      this.documentElement.ownerDocument = this;
      this.head.ownerDocument = this;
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

  const findByAttr = (root: FakeNode, attr: string): FakeElement | null => {
    if (root instanceof FakeElement && root.attrs.has(attr)) return root;
    for (const c of root.childNodes) {
      const hit = findByAttr(c, attr);
      if (hit) return hit;
    }
    return null;
  };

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

  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { PluginDropzone } = await import("./PluginParts");

  try {
    let archived = 0;
    let listCalls = 0;
    let onOpenCb: (() => void) | null = null;
    const container = document.createElement("div");
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(PluginDropzone, {
            installing: false,
            disabled: true,
            onPick: () => undefined,
            onArchive: () => {
              archived += 1;
            },
          }),
        );
      });

      const dropEl = container instanceof FakeNode ? findByAttr(container, "data-plugin-dropzone") : null;
      assert.ok(dropEl);
      let prevented = 0;
      await act(async () => {
        dropEl.dispatch("dragover", {
          preventDefault: () => {
            prevented += 1;
          },
        });
      });
      assert.equal(prevented, 1);
      assert.doesNotMatch(dropEl.getAttribute("class") ?? "", /\bbg-drop\b/);

      await act(async () => {
        dropEl.dispatch("drop", {
          preventDefault: () => {
            prevented += 1;
          },
          dataTransfer: { files: [{ name: "plugin.zip" }] },
        });
      });
      assert.equal(prevented, 2);
      assert.equal(archived, 0, "disabled dropzone must ignore dropped archive");

      // Test PluginsSection SSE reconnect triggers list() refresh.
      const bridge: Partial<Bridge> = {
        extensions: {
          list: async () => {
            listCalls += 1;
            return [];
          },
          get: async () => {
            throw new Error("unused");
          },
          installZip: async () => {
            throw new Error("unused");
          },
          enable: async () => {
            throw new Error("unused");
          },
          disable: async () => {
            throw new Error("unused");
          },
          uninstall: async () => ({ deleted: true, id: "" }),
          getConfig: async () => ({ config: {} }),
          setConfig: async () => {
            throw new Error("unused");
          },
          fetchAssetText: async () => "",
          callRpc: async <T = unknown>() => ({}) as T,
          emitEvent: async () => {
            throw new Error("unused");
          },
          subscribeEvents: (_onEvent, _onError, onOpen) => {
            onOpenCb = onOpen ?? null;
            return () => {
              onOpenCb = null;
            };
          },
        },
      };

      await act(async () => {
        root.render(
          createElement(
            AppContextProvider,
            {
              value: {
                bridge: bridge as Bridge,
                bridgeUrl: "http://127.0.0.1:8790",
                shell: "desktop",
                demo: false,
                health: "online",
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
            createElement(PluginsSection),
          ),
        );
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      assert.equal(listCalls, 1);

      await act(async () => {
        onOpenCb?.();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      assert.equal(listCalls, 1, "initial onOpen does not duplicate mount list()");

      await act(async () => {
        onOpenCb?.();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      assert.equal(listCalls, 2, "SSE reconnect onOpen re-syncs plugin list");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(g, k, desc);
      else Reflect.deleteProperty(g, k);
    }
  }
});

test("PluginsSection delegates SSE to active pluginRuntimeBridge and notifies it on install, toggle, config save, and uninstall", async () => {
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
    "addEventListener",
    "removeEventListener",
    "ResizeObserver",
    "MutationObserver",
    "matchMedia",
    "history",
    "location",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "window",
  ] as const;
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));

  type ListenerEntry = { cb: (ev: unknown) => void; capture: boolean };

  class FakeNode {
    nodeType: number;
    nodeName: string;
    ownerDocument: FakeDocument | null = null;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
    _text = "";
    listeners = new Map<string, ListenerEntry[]>();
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
    get isConnected(): boolean {
      let cur = this.parentNode;
      while (cur) {
        if (cur === doc) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    set textContent(v: string) {
      this._text = v;
    }
    get textContent(): string {
      return this._text;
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
    addEventListener(type: string, cb: (ev: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      const list = this.listeners.get(type) ?? [];
      list.push({ cb, capture });
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, cb: (ev: unknown) => void, opts?: boolean | { capture?: boolean }) {
      const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
      const list = this.listeners.get(type) ?? [];
      this.listeners.set(
        type,
        list.filter((entry) => entry.cb !== cb || entry.capture !== capture),
      );
    }
    dispatch(type: string, ev: unknown) {
      for (const entry of [...(this.listeners.get(type) ?? [])]) entry.cb(ev);
    }
    bubble(type: string, extra: Record<string, unknown> = {}) {
      const bubbleState = { stopped: false };
      const path: FakeNode[] = [this];
      for (let cur = this.parentNode; cur; cur = cur.parentNode) path.push(cur);
      const event = {
        type,
        target: this,
        srcElement: this,
        currentTarget: this as FakeNode,
        bubbles: true,
        cancelable: true,
        defaultPrevented: false,
        preventDefault() {
          event.defaultPrevented = true;
        },
        stopPropagation() {
          bubbleState.stopped = true;
        },
        ...extra,
      };
      for (let i = path.length - 1; i >= 0 && !bubbleState.stopped; i -= 1) {
        const node = path[i];
        if (!node) continue;
        event.currentTarget = node;
        for (const entry of [...(node.listeners.get(type) ?? [])]) {
          if (entry.capture) entry.cb(event);
        }
      }
      for (let i = 0; i < path.length && !bubbleState.stopped; i += 1) {
        const node = path[i];
        if (!node) continue;
        event.currentTarget = node;
        for (const entry of [...(node.listeners.get(type) ?? [])]) {
          if (!entry.capture) entry.cb(event);
        }
      }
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
    value = "";
    disabled = false;
    inert = false;
    scrollTop = 0;
    clientHeight = 100;
    scrollHeight = 100;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
    }
    get firstElementChild(): FakeElement | null {
      return this.childNodes.find((n): n is FakeElement => n instanceof FakeElement) ?? null;
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
      if (k === "disabled") this.disabled = true;
    }
    getAttribute(k: string) {
      return this.attrs.get(k) ?? null;
    }
    hasAttribute(k: string) {
      return this.attrs.has(k);
    }
    removeAttribute(k: string) {
      this.attrs.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    focus() {}
    blur() {}
    scrollBy() {}
    scrollTo() {}
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
  }
  class FakeDocument extends FakeNode {
    documentElement = new FakeElement("html");
    head = new FakeElement("head");
    body = new FakeElement("body");
    activeElement: FakeNode | null = null;
    defaultView: unknown = globalThis;
    constructor() {
      super(9, "#document");
      this.documentElement.ownerDocument = this;
      this.head.ownerDocument = this;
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
  }

  const doc = new FakeDocument();
  const textOf = (node: FakeNode): string => {
    if (node instanceof FakeText) return node._text;
    return node.childNodes.length > 0 ? node.childNodes.map(textOf).join("") : node._text;
  };
  const findAll = (root: FakeNode, pred: (el: FakeElement) => boolean): FakeElement[] => {
    const out: FakeElement[] = [];
    if (root instanceof FakeElement && pred(root)) out.push(root);
    for (const c of root.childNodes) out.push(...findAll(c, pred));
    return out;
  };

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
  setProp("addEventListener", () => {});
  setProp("removeEventListener", () => {});
  setProp(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  setProp(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  setProp("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  setProp("history", { state: null, pushState: () => {}, replaceState: () => {}, back: () => {} });
  setProp("location", { hash: "#/settings/plugins" });
  setProp("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
  setProp("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  setProp("window", globalThis);

  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");

  const makeRecord = (over: Partial<ExtensionRecord> = {}): ExtensionRecord => ({
    id: "hello.easy",
    name: "Hello Easy",
    version: "1.0.0",
    apiVersion: "octo.plugin/v1",
    status: "active",
    enabled: true,
    permissions: ["ui:slots"],
    manifest: {
      apiVersion: "octo.plugin/v1",
      id: "hello.easy",
      name: "Hello Easy",
      version: "1.0.0",
      permissions: ["ui:slots"],
      frontend: { entry: "frontend/index.js", slots: ["header.actions"] },
    },
    config: { greeting: "hi" },
    installedAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    ...over,
  });

  const appliedRecords: ExtensionRecord[] = [];
  const unloadedIds: string[] = [];
  const unregBridge = registerPluginRuntimeBridge({
    applyRecord: (rec) => appliedRecords.push(rec),
    unload: (id) => unloadedIds.push(id),
    sync: async () => undefined,
  });

  try {
    let subscribeEventsCalls = 0;
    let listCalls = 0;
    let currentRecords: ExtensionRecord[] = [makeRecord()];

    const bridge: Partial<Bridge> = {
      extensions: {
        list: async () => {
          listCalls += 1;
          return [...currentRecords];
        },
        get: async (id) => {
          const hit = currentRecords.find((r) => r.id === id);
          if (!hit) throw new Error("not found");
          return hit;
        },
        installZip: async () => {
          const added = makeRecord({ id: "hello.added", name: "Hello Added" });
          currentRecords = [...currentRecords, added];
          return added;
        },
        enable: async (id) => {
          const updated = makeRecord({ id, status: "active", enabled: true });
          currentRecords = currentRecords.map((r) => (r.id === id ? updated : r));
          return updated;
        },
        disable: async (id) => {
          const updated = makeRecord({ id, status: "disabled", enabled: false });
          currentRecords = currentRecords.map((r) => (r.id === id ? updated : r));
          return updated;
        },
        uninstall: async (id) => {
          currentRecords = currentRecords.filter((r) => r.id !== id);
          return { deleted: true, id };
        },
        getConfig: async (id) => ({
          config: currentRecords.find((r) => r.id === id)?.config ?? { greeting: "hi" },
        }),
        setConfig: async (id, config) => {
          const updated = makeRecord({ id, config });
          currentRecords = currentRecords.map((r) => (r.id === id ? updated : r));
          return updated;
        },
        fetchAssetText: async () => "",
        callRpc: async <T = unknown>() => ({}) as T,
        emitEvent: async () => {
          throw new Error("unused");
        },
        subscribeEvents: () => {
          subscribeEventsCalls += 1;
          return () => undefined;
        },
      },
    };

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    assert.ok(host instanceof FakeElement);
    const container = host;
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    try {
      await act(async () => {
        root.render(
          createElement(
            AppContextProvider,
            {
              value: {
                bridge: bridge as Bridge,
                bridgeUrl: "http://127.0.0.1:8790",
                shell: "desktop",
                demo: false,
                health: "online",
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
            createElement(PluginsSection),
          ),
        );
        await flush();
      });

      // (a) Active pluginRuntimeBridge suppresses duplicate EventSource inside PluginsSection.
      assert.equal(subscribeEventsCalls, 0);
      assert.equal(listCalls, 1);

      // (b) Disabling calls notifyPluginUnloaded -> bridge.unload(id); enabling calls notifyPluginRecord -> bridge.applyRecord.
      const toggleBtn = findAll(container, (el) => el.getAttribute("role") === "switch")[0];
      assert.ok(toggleBtn);
      await act(async () => {
        toggleBtn.bubble("click", { button: 0 });
        await flush();
      });
      assert.deepEqual(unloadedIds, ["hello.easy"]);

      const toggleBackBtn = findAll(container, (el) => el.getAttribute("role") === "switch")[0];
      assert.ok(toggleBackBtn);
      await act(async () => {
        toggleBackBtn.bubble("click", { button: 0 });
        await flush();
      });
      assert.equal(appliedRecords.length, 1);
      assert.equal(appliedRecords[0]?.id, "hello.easy");

      // (c) Saving config calls notifyPluginRecord(updated).
      const configureBtn = findAll(container, (el) => el.tagName === "BUTTON" && textOf(el).trim() === "Configure")[0];
      assert.ok(configureBtn);
      await act(async () => {
        configureBtn.bubble("click", { button: 0 });
        await flush();
      });
      const saveCfgBtn = findAll(container, (el) => el.tagName === "BUTTON" && textOf(el).trim() === "Save configuration")[0];
      assert.ok(saveCfgBtn);
      await act(async () => {
        saveCfgBtn.bubble("click", { button: 0 });
        await flush();
      });
      assert.equal(appliedRecords.length, 2);
      assert.equal(appliedRecords[1]?.id, "hello.easy");

      // (c2) Dropping a .zip opens the trust confirmation dialog; confirming installs and notifies bridge.applyRecord(installed).
      const dropEl = findAll(container, (el) => el.hasAttribute("data-plugin-dropzone"))[0];
      assert.ok(dropEl);
      await act(async () => {
        dropEl.dispatch("drop", {
          preventDefault: () => undefined,
          dataTransfer: {
            files: [{ name: "hello-added.zip", arrayBuffer: async () => new Uint8Array([80, 75, 5, 6]).buffer }],
          },
        });
        await flush();
      });
      assert.equal(
        appliedRecords.some((r) => r.id === "hello.added"),
        false,
        "plugin must not install before confirming the security/trust notice",
      );
      const installDialog = findAll(doc.body, (el) => el.getAttribute("role") === "dialog")[0];
      assert.ok(installDialog);
      assert.match(textOf(installDialog), /page context with no isolation/i);
      const confirmInstallBtn = findAll(installDialog, (el) => el.tagName === "BUTTON" && textOf(el).trim() === "Install plugin")[0];
      assert.ok(confirmInstallBtn);
      await act(async () => {
        confirmInstallBtn.bubble("click", { button: 0 });
        await flush();
      });
      assert.equal(
        appliedRecords.some((r) => r.id === "hello.added"),
        true,
      );

      // (b2) Confirming uninstall calls bridge.unload(id).
      const rowUninstallBtn = findAll(container, (el) => el.tagName === "BUTTON" && textOf(el).trim() === "Uninstall")[0];
      assert.ok(rowUninstallBtn);
      await act(async () => {
        rowUninstallBtn.bubble("click", { button: 0 });
        await flush();
      });
      const dialogEl = findAll(doc.body, (el) => el.getAttribute("role") === "dialog").at(-1);
      assert.ok(dialogEl);
      const confirmBtn = findAll(dialogEl, (el) => el.tagName === "BUTTON" && textOf(el).trim() === "Uninstall")[0];
      assert.ok(confirmBtn);
      await act(async () => {
        confirmBtn.bubble("click", { button: 0 });
        await flush();
      });
      assert.deepEqual(unloadedIds, ["hello.easy", "hello.easy"]);

      // (d) Shared pluginRuntimeBus events & reconnect signals refresh PluginsSection list without reloading.
      const beforeBusList = listCalls;
      await act(async () => {
        publishPluginBusEvent({
          eventId: "ev_bus_1",
          seq: 1,
          type: "plugin.activated",
          source: "harness",
          timestamp: "2026-12-08T00:00:00Z",
          payload: { pluginId: "hello.added" },
        });
        await flush();
      });
      assert.equal(listCalls, beforeBusList + 1);

      await act(async () => {
        publishPluginBusReconnect();
        await flush();
      });
      assert.equal(listCalls, beforeBusList + 2);
      assert.equal(subscribeEventsCalls, 0);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    unregBridge();
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(g, k, desc);
      else Reflect.deleteProperty(g, k);
    }
  }
});

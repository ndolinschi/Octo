import type { Bridge, Provider, ProvidersResponse, SettingsUpdate, SettingsView } from "@octo/agent-client";
import { SETTING_IDS } from "@octo/agent-client";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider } from "../../state/app";
import { HostProvider } from "../../state/host";
import { ConnectDetail } from "../shared/providers/ConnectDetail";
import { HarnessSettingsProvider } from "./harnessSettings";
import { SettingsActionsProvider } from "./pageContext";
import { ProvidersSection } from "./ProvidersSection";

function installDom() {
  const keys = [
    "IS_REACT_ACT_ENVIRONMENT",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "HTMLIFrameElement",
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
    readonly namespaceURI = "http://www.w3.org/1999/xhtml";
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    value = "";
    disabled = false;
    constructor(tag: string) {
      super(1, tag.toUpperCase());
      this.tagName = tag.toUpperCase();
    }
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
    get textContent(): string {
      return this.childNodes.map((c) => (c instanceof FakeText ? c.data : c instanceof FakeElement ? c.textContent : "")).join("");
    }
    set textContent(v: string) {
      this.childNodes = v ? [new FakeText(v)] : [];
    }
    focus() {}
    scrollIntoView() {}
    querySelector(): FakeElement | null {
      return null;
    }
    querySelectorAll(): FakeElement[] {
      return [];
    }
  }

  class FakeText extends FakeNode {
    data: string;
    constructor(data: string) {
      super(3, "#text");
      this.data = data;
    }
    get nodeValue(): string {
      return this.data;
    }
    set nodeValue(v: string | null) {
      this.data = v ?? "";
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
    getElementById(): FakeElement | null {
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
    getComputedStyle: () => ({}),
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

  const walk = (node: FakeNode, pred: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] => {
    if (node instanceof FakeElement && pred(node)) out.push(node);
    for (const c of node.childNodes) walk(c, pred, out);
    return out;
  };
  const propsOf = (el: FakeElement): Record<string, unknown> => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    return key ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>) : {};
  };

  return {
    doc,
    FakeElement,
    walk,
    propsOf,
    restore() {
      for (const k of keys) {
        const prev = saved.get(k);
        if (prev) Object.defineProperty(g, k, prev);
        else Reflect.deleteProperty(g, k);
      }
    },
  };
}

function makeHarnessEnv(opts: { anthropicRestart?: boolean } = {}) {
  const values = new Map<string, string | boolean | string[]>([
    [SETTING_IDS.opencodeBaseUrl, "https://opencode.ai/zen/v1"],
    [SETTING_IDS.opencodeSdk, "auto"],
    [SETTING_IDS.routerEnabled, false],
  ]);
  if (opts.anthropicRestart) values.set(SETTING_IDS.anthropicApiKey, "sk-ant-1234567890123456");
  const puts: SettingsUpdate[] = [];
  const refreshed: string[] = [];

  const view = (): SettingsView => ({
    restart_required: opts.anthropicRestart ? [SETTING_IDS.anthropicApiKey] : [],
    settings: [
      {
        id: SETTING_IDS.anthropicApiKey,
        kind: "secret",
        label: "Anthropic API key",
        group: "keys",
        set: values.has(SETTING_IDS.anthropicApiKey),
        source: values.has(SETTING_IDS.anthropicApiKey) ? "file" : "default",
        applies: "restart",
        editable: true,
      },
      {
        id: SETTING_IDS.opencodeApiKey,
        kind: "secret",
        label: "OpenCode API key",
        group: "keys",
        set: values.has(SETTING_IDS.opencodeApiKey),
        ...(typeof values.get(SETTING_IDS.opencodeApiKey) === "string" ? { hint: `…${String(values.get(SETTING_IDS.opencodeApiKey)).slice(-4)}` } : {}),
        source: values.has(SETTING_IDS.opencodeApiKey) ? "file" : "default",
        applies: "now",
        editable: true,
      },
      {
        id: SETTING_IDS.opencodeBaseUrl,
        kind: "text",
        label: "OpenCode API base URL",
        group: "keys",
        value: (values.get(SETTING_IDS.opencodeBaseUrl) as string | undefined) ?? "https://opencode.ai/zen/v1",
        set: values.has(SETTING_IDS.opencodeBaseUrl),
        source: "file",
        applies: "now",
        editable: true,
      },
      {
        id: SETTING_IDS.opencodeSdk,
        kind: "text",
        label: "OpenCode SDK transport",
        group: "keys",
        value: (values.get(SETTING_IDS.opencodeSdk) as string | undefined) ?? "auto",
        set: values.has(SETTING_IDS.opencodeSdk),
        source: "file",
        applies: "now",
        editable: true,
      },
      {
        id: SETTING_IDS.routerEnabled,
        kind: "bool",
        label: "Use the Octo router",
        group: "router",
        value: false,
        set: false,
        source: "default",
        applies: "restart",
        editable: true,
      },
      {
        id: SETTING_IDS.routerUpstreamKey,
        kind: "secret",
        label: "Router upstream key",
        group: "router",
        set: false,
        source: "default",
        applies: "restart",
        editable: true,
      },
    ],
  });

  const providers = (): ProvidersResponse => {
    const ocReady = values.has(SETTING_IDS.opencodeApiKey);
    const url = String(values.get(SETTING_IDS.opencodeBaseUrl) ?? "https://opencode.ai/zen/v1");
    const isGo = url.includes("/zen/go");
    const api: Provider = {
      id: "api",
      kind: "api",
      label: "Anthropic API",
      state: values.has(SETTING_IDS.anthropicApiKey) ? "ready" : "not_connected",
      reason: values.has(SETTING_IDS.anthropicApiKey) ? "" : "No API key",
      install_hint: "",
      login_hint: "",
      models: [{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", source: "catalogue" }],
      default_model: "claude-sonnet-5-5",
      flat_rate: false,
    };
    const opencodeApi: Provider = {
      id: "opencode-api",
      kind: "api",
      label: "OpenCode API",
      state: ocReady ? "ready" : "not_connected",
      reason: ocReady ? "" : "No OpenCode API key is configured.",
      install_hint: "",
      login_hint: "Add an API key in Settings (OPENCODE_API_KEY).",
      models: isGo
        ? [{ id: "glm-4.7", label: "GLM-4.7", source: "catalogue" }]
        : [
            { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", source: "catalogue" },
            { id: "gpt-5.2-codex", label: "GPT-5.2 Codex", source: "catalogue" },
          ],
      default_model: isGo ? "glm-4.7" : "claude-sonnet-4-5",
      flat_rate: isGo,
      accepts_custom_model: true,
    };
    return {
      connected: [api, opencodeApi].filter((p) => p.state === "ready").length,
      suggested: { orchestrator: "", fast: "", balanced: "", deep: "" },
      providers: [api, opencodeApi],
    };
  };

  const bridge = {
    listProjects: async () => [],
    getConfig: async () => ({ default_models: { orchestrator: "", fast: "", balanced: "", deep: "" }, default_max_depth: 2 }) as never,
    getProviders: async () => providers(),
    listProviders: async () => providers(),
    refreshProviderModels: async (id: string) => {
      refreshed.push(id);
      return providers().providers.find((p) => p.id === id) ?? null;
    },
    health: async () => ({ ok: true, version: "1.0.0" }),
    getSettings: async () => view(),
    putSettings: async (u: SettingsUpdate) => {
      puts.push(u);
      for (const [k, v] of Object.entries(u.set ?? {})) values.set(k, v);
      for (const k of u.unset ?? []) values.delete(k);
      return view();
    },
  } as unknown as Bridge;

  return { bridge, puts, refreshed, providers };
}

test("ProvidersSection keeps Anthropic vs OpenCode restart status separate and OpenCodeConfig saves Endpoint & SDK", async () => {
  const dom = installDom();
  try {
    const env = makeHarnessEnv({ anthropicRestart: true });
    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(AppProvider, {
            bridge: env.bridge,
            bridgeUrl: "http://127.0.0.1:8790",
            shell: "web",
            demo: false,
            children: createElement(
              HostProvider,
              { value: {} },
              createElement(
                SettingsActionsProvider,
                { value: { connect: () => {}, restart: () => {} } },
                createElement(HarnessSettingsProvider, null, createElement(ProvidersSection)),
              ),
            ),
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const rootNode = container as unknown as InstanceType<typeof dom.FakeElement>;
      const apiRow = dom.walk(rootNode, (el) => el.getAttribute("id") === "row-provider-api")[0];
      assert.ok(apiRow);
      assert.match(apiRow.textContent, /Restart needed/, "Anthropic API shows Restart needed");
      const showMoreBtn = dom.walk(rootNode, (el) => el.getAttribute("aria-label") === "Show more providers")[0];
      assert.ok(showMoreBtn, "Not set up group starts folded when Anthropic API is ready");
      await act(async () => {
        (dom.propsOf(showMoreBtn).onClick as (() => void) | undefined)?.();
      });
      const ocRow = dom.walk(rootNode, (el) => el.getAttribute("id") === "row-provider-opencode-api")[0];
      assert.ok(ocRow);
      assert.doesNotMatch(ocRow.textContent, /Restart needed/, "OpenCode API must NOT show Restart needed for ANTHROPIC_API_KEY");

      // Expand OpenCode API detail row.
      const toggleBtn = dom.walk(ocRow, (el) => el.tagName === "BUTTON")[0];
      assert.ok(toggleBtn);
      await act(async () => {
        (dom.propsOf(toggleBtn).onClick as (() => void) | undefined)?.();
      });

      const detail = dom.walk(rootNode, (el) => el.hasAttribute("data-provider-detail"))[0];
      assert.ok(detail, "OpenCode API detail expanded");
      // Verify opencode.ai/auth link and OpenCode API key section exist.
      const keySection = dom.walk(detail, (el) => el.getAttribute("id") === "row-opencode-api-key")[0];
      assert.ok(keySection);
      const links = dom.walk(keySection, (el) => el.tagName === "A");
      assert.equal(links[0]?.getAttribute("href"), "https://opencode.ai/auth");

      // Click OpenCode Go preset and OpenAI SDK transport.
      const goBtn = dom.walk(detail, (el) => el.tagName === "BUTTON" && el.textContent === "OpenCode Go")[0];
      const openaiBtn = dom.walk(detail, (el) => el.tagName === "BUTTON" && el.textContent === "OpenAI SDK")[0];
      const refreshBtn = dom.walk(detail, (el) => el.tagName === "BUTTON" && el.textContent.includes("Refresh"))[0];
      assert.ok(goBtn && openaiBtn && refreshBtn);

      await act(async () => {
        (dom.propsOf(goBtn).onClick as (() => void) | undefined)?.();
        (dom.propsOf(openaiBtn).onClick as (() => void) | undefined)?.();
        (dom.propsOf(refreshBtn).onClick as (() => void) | undefined)?.();
        await new Promise((r) => setTimeout(r, 20));
      });

      assert.ok(env.puts.some((u) => u.set?.[SETTING_IDS.opencodeBaseUrl] === "https://opencode.ai/zen/go/v1"));
      assert.ok(env.puts.some((u) => u.set?.[SETTING_IDS.opencodeSdk] === "openai"));
      assert.deepEqual(env.refreshed, ["opencode-api"]);

      // Click Custom preset -> custom URL TextField mounts and saves typed URL on Enter.
      const customBtn = dom.walk(detail, (el) => el.tagName === "BUTTON" && el.textContent === "Custom")[0];
      assert.ok(customBtn);
      await act(async () => {
        (dom.propsOf(customBtn).onClick as (() => void) | undefined)?.();
      });
      const urlInput = dom.walk(detail, (el) => el.tagName === "INPUT" && el.getAttribute("aria-label") === "Custom OpenCode base URL")[0];
      assert.ok(urlInput);
      await act(async () => {
        urlInput.value = "http://127.0.0.1:4000/v1";
        (dom.propsOf(urlInput).onChange as ((e: unknown) => void) | undefined)?.({ target: urlInput });
      });
      await act(async () => {
        (dom.propsOf(urlInput).onKeyDown as ((e: unknown) => void) | undefined)?.({ key: "Enter", preventDefault: () => {} });
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.ok(env.puts.some((u) => u.set?.[SETTING_IDS.opencodeBaseUrl] === "http://127.0.0.1:4000/v1"));
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

test("ConnectDetail for opencode-api saves OPENCODE_API_KEY and links to opencode.ai/auth", async () => {
  const dom = installDom();
  try {
    const env = makeHarnessEnv();
    const oc = env.providers().providers.find((p) => p.id === "opencode-api");
    assert.ok(oc);
    const container = dom.doc.createElement("div") as unknown as HTMLElement;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(AppProvider, {
            bridge: env.bridge,
            bridgeUrl: "http://127.0.0.1:8790",
            shell: "web",
            demo: false,
            children: createElement(HostProvider, { value: {} }, createElement(ConnectDetail, { provider: oc })),
          }),
        );
        await new Promise((r) => setTimeout(r, 20));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const rootNode = container as unknown as InstanceType<typeof dom.FakeElement>;
      assert.match(rootNode.textContent, /OpenCode API key/);
      assert.doesNotMatch(rootNode.textContent, /Anthropic API key/);
      const link = dom.walk(rootNode, (el) => el.tagName === "A")[0];
      assert.equal(link?.getAttribute("href"), "https://opencode.ai/auth");

      const input = dom.walk(rootNode, (el) => el.tagName === "INPUT")[0];
      const form = dom.walk(rootNode, (el) => el.tagName === "FORM")[0];
      assert.ok(input && form);
      await act(async () => {
        input.value = "sk-oc-secret";
        (dom.propsOf(input).onChange as ((e: unknown) => void) | undefined)?.({ target: input });
      });
      await act(async () => {
        (dom.propsOf(form).onSubmit as ((e: unknown) => void) | undefined)?.({ preventDefault: () => {} });
        await new Promise((r) => setTimeout(r, 20));
      });

      assert.ok(env.puts.some((u) => u.set?.[SETTING_IDS.opencodeApiKey] === "sk-oc-secret"));
      assert.equal(
        env.puts.some((u) => u.set?.[SETTING_IDS.anthropicApiKey] !== undefined),
        false,
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    dom.restore();
  }
});

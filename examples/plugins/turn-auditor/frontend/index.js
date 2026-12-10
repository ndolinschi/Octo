// Zero-dependency single-file ESM UI for octo.turn-auditor.
// Uses host-provided sdk.react (never bundles its own React instance).

const METRICS_TOPIC = "ext.octo.turn-auditor.metrics";
const REDACTION_MARKER = "[REDACTED_BY_TURN_AUDITOR]";
const BLOCKED_MARKER = "Blocked by Turn Auditor policy";

const EMPTY_STATS = {
  httpRequests: 0,
  turnsStarted: 0,
  turnsCompleted: 0,
  toolCalls: 0,
  blockedTools: 0,
  redactions: 0,
  eventsReceived: 0,
};

function normalizeStats(raw) {
  if (!raw || typeof raw !== "object") return { ...EMPTY_STATS };
  return {
    httpRequests: Number(raw.httpRequests) || 0,
    turnsStarted: Number(raw.turnsStarted) || 0,
    turnsCompleted: Number(raw.turnsCompleted) || 0,
    toolCalls: Number(raw.toolCalls) || 0,
    blockedTools: Number(raw.blockedTools) || 0,
    redactions: Number(raw.redactions) || 0,
    eventsReceived: Number(raw.eventsReceived) || 0,
  };
}

function formatClock(timestamp) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return String(timestamp);
  return date.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatPayload(payload) {
  if (payload === undefined || payload === null) return "";
  if (typeof payload === "string") return payload;
  try {
    const text = JSON.stringify(payload);
    return text.length > 220 ? `${text.slice(0, 220)}...` : text;
  } catch {
    return String(payload);
  }
}

export function activate(sdk) {
  if (!sdk || !sdk.react || typeof sdk.react.createElement !== "function") {
    throw new Error("Turn Auditor plugin requires sdk.react.createElement");
  }

  const { createElement: h, useState, useEffect } = sdk.react;
  let disposed = false;
  let refreshTimer = null;
  let inspectorMountCount = 0;

  let state = {
    stats: { ...EMPTY_STATS },
    recentEvents: [],
    config: null,
    lastTurnId: "",
    lastStatus: "",
    loaded: false,
    busy: false,
    error: null,
  };

  const listeners = new Set();

  function notify() {
    if (disposed) return;
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        // Ignore subscriber render errors
      }
    }
  }

  function setState(patch) {
    state = { ...state, ...patch };
    notify();
  }

  async function refresh() {
    if (disposed || typeof sdk.api?.callRpc !== "function") return;
    try {
      const res = await sdk.api.callRpc("getStats");
      if (disposed) return;
      if (res && typeof res === "object") {
        setState({
          stats: normalizeStats(res.stats),
          recentEvents: Array.isArray(res.recentEvents) ? res.recentEvents : [],
          config: res.config && typeof res.config === "object" ? res.config : state.config,
          loaded: true,
          error: null,
        });
      }
    } catch (err) {
      if (disposed) return;
      setState({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function resetStats() {
    if (disposed || typeof sdk.api?.callRpc !== "function") return;
    setState({ busy: true, error: null });
    try {
      const res = await sdk.api.callRpc("resetStats");
      if (disposed) return;
      setState({
        stats: normalizeStats(res?.stats),
        recentEvents: [],
        lastTurnId: "",
        lastStatus: "reset",
        loaded: true,
        busy: false,
        error: null,
      });
      sdk.ui?.toast?.({
        title: "Turn Auditor",
        message: "Telemetry counters and event timeline cleared.",
        tone: "info",
      });
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      setState({ busy: false, error: msg });
      sdk.ui?.toast?.({
        title: "Turn Auditor",
        message: `Failed to reset stats: ${msg}`,
        tone: "error",
      });
    }
  }

  function scheduleRefresh() {
    if (disposed || refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refresh();
    }, 150);
  }

  function useAuditorState() {
    const [snap, setSnap] = useState(state);
    useEffect(() => {
      setSnap(state);
      listeners.add(setSnap);
      return () => {
        listeners.delete(setSnap);
      };
    }, []);
    return snap;
  }

  function openInspector() {
    sdk.ui?.openPanel?.("inspector");
  }

  function HeaderPill() {
    const snap = useAuditorState();
    const { stats, loaded } = snap;
    const dotClass = stats.blockedTools > 0 ? "ta-dot ta-dot-err" : stats.redactions > 0 ? "ta-dot ta-dot-warn" : loaded ? "ta-dot ta-dot-ok" : "ta-dot";

    return h(
      "button",
      {
        type: "button",
        className: "ta-pill",
        onClick: openInspector,
        "aria-label": "Open Turn Auditor inspector",
        title: `Turn Auditor — ${stats.turnsCompleted} turns, ${stats.toolCalls} tools, ${stats.blockedTools} blocked`,
      },
      h("span", { className: dotClass, "aria-hidden": true }),
      h("span", { className: "ta-pill-title" }, "Turn Auditor"),
      h("span", { className: "ta-pill-counts" }, `${stats.turnsCompleted}/${stats.toolCalls}/${stats.blockedTools}`),
    );
  }

  function InspectorPanel() {
    const snap = useAuditorState();

    useEffect(() => {
      inspectorMountCount += 1;
      void refresh();
      return () => {
        inspectorMountCount = Math.max(0, inspectorMountCount - 1);
      };
    }, []);

    const { stats, recentEvents, config, loaded, busy, error, lastTurnId, lastStatus } = snap;
    const orderedEvents = [...recentEvents].reverse();

    const dotClass = error
      ? "ta-dot ta-dot-err"
      : stats.blockedTools > 0
        ? "ta-dot ta-dot-err"
        : stats.redactions > 0
          ? "ta-dot ta-dot-warn"
          : loaded
            ? "ta-dot ta-dot-ok"
            : "ta-dot";

    const statusLabel = error ? "Offline" : loaded ? "Active" : "Connecting";

    const statCards = [
      {
        label: "Turns",
        value: stats.turnsCompleted,
        meta: `${stats.turnsStarted} started`,
        toneClass: "",
      },
      {
        label: "Tools",
        value: stats.toolCalls,
        meta: "afterToolCall",
        toneClass: "",
      },
      {
        label: "Blocked",
        value: stats.blockedTools,
        meta: "policy aborts",
        toneClass: stats.blockedTools > 0 ? "ta-tone-err" : "",
      },
      {
        label: "Redactions",
        value: stats.redactions,
        meta: "sanitized outputs",
        toneClass: stats.redactions > 0 ? "ta-tone-warn" : "",
      },
      {
        label: "HTTP",
        value: stats.httpRequests,
        meta: "http.request",
        toneClass: "",
      },
      {
        label: "Events",
        value: stats.eventsReceived,
        meta: "bus deliveries",
        toneClass: "",
      },
    ];

    return h(
      "div",
      { className: "ta-panel", "data-testid": "turn-auditor-inspector" },
      h(
        "div",
        { className: "ta-header" },
        h(
          "div",
          { className: "ta-title-wrap" },
          h(
            "div",
            { className: "ta-title-row" },
            h("h2", { className: "ta-title" }, "Turn Auditor"),
            h("span", { className: "ta-status-tag" }, h("span", { className: dotClass, "aria-hidden": true }), h("span", null, statusLabel)),
          ),
          h(
            "p",
            { className: "ta-subtitle" },
            lastTurnId ? `Last audited turn: ${lastTurnId} (${lastStatus || "completed"})` : "Middleware policy, secret redaction & live turn telemetry",
          ),
        ),
        h(
          "div",
          { className: "ta-actions" },
          h(
            "button",
            {
              type: "button",
              className: "ta-btn",
              onClick: () => void refresh(),
              disabled: busy,
            },
            "Refresh",
          ),
          h(
            "button",
            {
              type: "button",
              className: "ta-btn",
              onClick: () => void resetStats(),
              disabled: busy,
            },
            "Reset Stats",
          ),
          h(
            "button",
            {
              type: "button",
              className: "ta-btn ta-btn-accent",
              onClick: () => {
                sdk.ui?.toast?.({
                  title: "Turn Auditor",
                  message: `Audited ${stats.turnsCompleted} turns, ${stats.toolCalls} tools, ${stats.redactions} redactions.`,
                  tone: "success",
                });
              },
            },
            "Test Toast",
          ),
        ),
      ),
      error ? h("div", { className: "ta-error-line", role: "alert" }, `Backend error: ${error}`) : null,
      h(
        "div",
        { className: "ta-stats-grid" },
        statCards.map((card) =>
          h(
            "div",
            { key: card.label, className: "ta-stat-card" },
            h("span", { className: "ta-stat-label" }, card.label),
            h("span", { className: card.toneClass ? `ta-stat-value ${card.toneClass}` : "ta-stat-value" }, String(card.value)),
            h("span", { className: "ta-stat-meta" }, card.meta),
          ),
        ),
      ),
      config
        ? h(
            "section",
            { className: "ta-section" },
            h("div", { className: "ta-section-head" }, h("h3", { className: "ta-section-title" }, "Active Policy")),
            h(
              "div",
              { className: "ta-policy-card" },
              h(
                "div",
                { className: "ta-policy-row" },
                h("span", { className: "ta-policy-key" }, "Prompt Tagging"),
                h(
                  "span",
                  { className: "ta-policy-val" },
                  h("span", { className: "ta-chip" }, config.tagPrompt ? config.promptPrefix || "[TurnAuditor]" : "disabled"),
                ),
              ),
              h(
                "div",
                { className: "ta-policy-row" },
                h("span", { className: "ta-policy-key" }, "Blocked Patterns"),
                h(
                  "span",
                  { className: "ta-policy-val" },
                  Array.isArray(config.blockedToolPatterns) && config.blockedToolPatterns.length > 0
                    ? config.blockedToolPatterns.map((p, idx) => h("span", { key: `${idx}-${p}`, className: "ta-chip" }, p))
                    : h("span", { className: "ta-stat-meta" }, "none"),
                ),
              ),
              h(
                "div",
                { className: "ta-policy-row" },
                h("span", { className: "ta-policy-key" }, "Redact Patterns"),
                h(
                  "span",
                  { className: "ta-policy-val" },
                  Array.isArray(config.redactPatterns) && config.redactPatterns.length > 0
                    ? config.redactPatterns.map((p, idx) => h("span", { key: `${idx}-${p}`, className: "ta-chip" }, p))
                    : h("span", { className: "ta-stat-meta" }, "none"),
                ),
              ),
            ),
          )
        : null,
      h(
        "section",
        { className: "ta-section" },
        h(
          "div",
          { className: "ta-section-head" },
          h("h3", { className: "ta-section-title" }, "Recent Events"),
          h("span", { className: "ta-section-meta" }, `${orderedEvents.length} / 25`),
        ),
        orderedEvents.length === 0
          ? h("div", { className: "ta-empty" }, "No events recorded yet. Run a turn or tool call to view live telemetry.")
          : h(
              "div",
              { className: "ta-timeline" },
              orderedEvents.map((ev, idx) =>
                h(
                  "div",
                  { key: ev.eventId || `${ev.seq}-${ev.type}-${idx}`, className: "ta-event-row" },
                  h(
                    "div",
                    { className: "ta-event-top" },
                    h("span", { className: "ta-event-type" }, ev.type || "event"),
                    h("span", { className: "ta-event-time" }, [ev.seq ? `#${ev.seq}` : "", formatClock(ev.timestamp)].filter(Boolean).join(" · ")),
                  ),
                  ev.payload !== undefined ? h("pre", { className: "ta-event-payload" }, formatPayload(ev.payload)) : null,
                ),
              ),
            ),
      ),
    );
  }

  function TurnFooterBadge(ctx) {
    const snap = useAuditorState();
    const { stats, loaded } = snap;
    const turnId = ctx?.turnId ?? ctx?.turn?.prompt?.id ?? ctx?.reply?.id ?? "";
    const hasData = loaded && (stats.turnsStarted > 0 || stats.turnsCompleted > 0 || stats.toolCalls > 0 || stats.blockedTools > 0 || stats.redactions > 0);
    if (!hasData && !turnId) return null;

    const parts = [`${stats.turnsCompleted} turns`, `${stats.toolCalls} tools`];
    if (stats.redactions > 0) parts.push(`${stats.redactions} redacted`);
    if (stats.blockedTools > 0) parts.push(`${stats.blockedTools} blocked`);

    const dotClass = stats.blockedTools > 0 ? "ta-dot ta-dot-err" : stats.redactions > 0 ? "ta-dot ta-dot-warn" : "ta-dot ta-dot-ok";

    return h(
      "button",
      {
        type: "button",
        className: "ta-inline-badge",
        onClick: openInspector,
        title: "Open Turn Auditor Inspector",
      },
      h("span", { className: dotClass, "aria-hidden": true }),
      h("span", null, `Audited · ${parts.join(" · ")}`),
    );
  }

  function ToolResultBadge(ctx) {
    const output = String(ctx?.output ?? ctx?.content ?? ctx?.result?.content ?? ctx?.toolResult?.content ?? "");
    const hasRedaction = output.includes(REDACTION_MARKER);
    const hasBlocked = output.includes(BLOCKED_MARKER);
    if (!hasRedaction && !hasBlocked) return null;

    return h(
      "div",
      {
        className: hasBlocked ? "ta-tool-badge ta-tone-err" : "ta-tool-badge ta-tone-warn",
        role: "status",
      },
      h("span", {
        className: hasBlocked ? "ta-dot ta-dot-err" : "ta-dot ta-dot-warn",
        "aria-hidden": true,
      }),
      h("span", null, hasBlocked ? "Blocked by Turn Auditor policy" : "Sensitive pattern redacted by Turn Auditor"),
    );
  }

  const disposers = [];

  if (typeof sdk.events?.subscribe === "function") {
    const unsubMetrics = sdk.events.subscribe(METRICS_TOPIC, (env) => {
      if (disposed) return;
      const payload = env && typeof env === "object" && "payload" in env && env.payload && typeof env.payload === "object" ? env.payload : env;
      if (payload && typeof payload === "object") {
        setState({
          stats: normalizeStats(payload),
          lastTurnId: typeof payload.lastTurnId === "string" ? payload.lastTurnId : state.lastTurnId,
          lastStatus: typeof payload.status === "string" ? payload.status : state.lastStatus,
          loaded: true,
          error: null,
        });
        if (inspectorMountCount > 0) {
          scheduleRefresh();
        }
      }
    });
    if (typeof unsubMetrics === "function") disposers.push(unsubMetrics);
  }

  if (typeof sdk.slots?.register === "function") {
    const unsubHeader = sdk.slots.register("header.actions", {
      id: "turn-auditor-header",
      order: 100,
      render: (ctx) => h(HeaderPill, ctx || {}),
    });
    if (typeof unsubHeader === "function") disposers.push(unsubHeader);

    const unsubTurnFooter = sdk.slots.register("chat.turn.footer", {
      id: "turn-auditor-footer",
      order: 100,
      render: (ctx) => h(TurnFooterBadge, ctx || {}),
    });
    if (typeof unsubTurnFooter === "function") disposers.push(unsubTurnFooter);

    const unsubToolResult = sdk.slots.register("chat.tool.result", {
      id: "turn-auditor-tool-result",
      order: 100,
      render: (ctx) => h(ToolResultBadge, ctx || {}),
    });
    if (typeof unsubToolResult === "function") disposers.push(unsubToolResult);
  }

  if (typeof sdk.slots?.registerPanel === "function") {
    const unsubPanel = sdk.slots.registerPanel({
      id: "inspector",
      title: "Turn Auditor",
      render: (ctx) => h(InspectorPanel, ctx || {}),
    });
    if (typeof unsubPanel === "function") disposers.push(unsubPanel);
  }

  void refresh();

  return () => {
    disposed = true;
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    listeners.clear();
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // Ignore cleanup errors during deactivation
      }
    }
  };
}

export default { activate };

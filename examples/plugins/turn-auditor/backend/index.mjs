// Zero-dependency Node ESM JSON-RPC 2.0 backend for octo.turn-auditor.
// Communicates strictly over stdin/stdout NDJSON (never write logs to stdout).

const PLUGIN_ID = "octo.turn-auditor";
const METRICS_TOPIC = "ext.octo.turn-auditor.metrics";
const REDACTION_MARKER = "[REDACTED_BY_TURN_AUDITOR]";
const MAX_RECENT_EVENTS = 25;

const DEFAULT_CONFIG = {
  tagPrompt: true,
  promptPrefix: "[TurnAuditor]",
  blockedToolPatterns: ["rm -rf /"],
  redactPatterns: ["SECRET_CANARY_TOKEN"],
};

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneConfig(cfg) {
  return {
    tagPrompt: cfg.tagPrompt,
    promptPrefix: cfg.promptPrefix,
    blockedToolPatterns: [...cfg.blockedToolPatterns],
    redactPatterns: [...cfg.redactPatterns],
  };
}

function mergeConfig(base, patch) {
  if (!isPlainObject(patch)) return cloneConfig(base);
  return {
    tagPrompt: typeof patch.tagPrompt === "boolean" ? patch.tagPrompt : base.tagPrompt,
    promptPrefix: typeof patch.promptPrefix === "string" ? patch.promptPrefix : base.promptPrefix,
    blockedToolPatterns: Array.isArray(patch.blockedToolPatterns)
      ? patch.blockedToolPatterns.map((item) => String(item)).filter((item) => item.length > 0)
      : [...base.blockedToolPatterns],
    redactPatterns: Array.isArray(patch.redactPatterns)
      ? patch.redactPatterns.map((item) => String(item)).filter((item) => item.length > 0)
      : [...base.redactPatterns],
  };
}

function createInitialStats() {
  return {
    httpRequests: 0,
    turnsStarted: 0,
    turnsCompleted: 0,
    toolCalls: 0,
    blockedTools: 0,
    redactions: 0,
    eventsReceived: 0,
  };
}

function loadEnvConfig() {
  const raw = process.env.OCTO_PLUGIN_CONFIG;
  if (!raw) return cloneConfig(DEFAULT_CONFIG);
  try {
    const parsed = JSON.parse(raw);
    return mergeConfig(DEFAULT_CONFIG, parsed);
  } catch {
    return cloneConfig(DEFAULT_CONFIG);
  }
}

let config = loadEnvConfig();
let dataDir = process.env.OCTO_PLUGIN_DATA_DIR || "";
let stats = createInitialStats();
let eventCounts = {};
let recentEvents = [];
let shuttingDown = false;

function writeFrame(frame) {
  return process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendResponse(id, result) {
  return writeFrame({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return writeFrame({ jsonrpc: "2.0", id, error });
}

function sendNotification(method, params) {
  return writeFrame({ jsonrpc: "2.0", method, params });
}

function logMessage(level, message) {
  sendNotification("log", { level, message });
}

function emitMetrics({ projectId, sessionId, lastTurnId, status } = {}) {
  const params = {
    type: METRICS_TOPIC,
    payload: {
      ...stats,
      lastTurnId: lastTurnId || "",
      status: status || "",
    },
  };
  if (typeof projectId === "string" && projectId.length > 0) {
    params.projectId = projectId;
  }
  if (typeof sessionId === "string" && sessionId.length > 0) {
    params.sessionId = sessionId;
  }
  sendNotification("event/emit", params);
}

function findHeaderCaseInsensitive(headers, targetName) {
  if (!isPlainObject(headers)) return undefined;
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return typeof value === "string" ? value : String(value ?? "");
    }
  }
  return undefined;
}

function summarizeValue(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > 240 ? `${value.slice(0, 240)}...` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (depth >= 2) {
    return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, 8).map((item) => summarizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    const entries = Object.entries(value).slice(0, 12);
    for (const [k, v] of entries) {
      out[k] = summarizeValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function handleMiddlewareInvoke(params) {
  const hook = typeof params?.hook === "string" ? params.hook : "";
  const payload = isPlainObject(params?.payload) ? params.payload : {};

  switch (hook) {
    case "http.request": {
      stats.httpRequests += 1;
      const headers = payload.headers ?? payload.Headers ?? {};
      const probe = findHeaderCaseInsensitive(headers, "x-turn-auditor-probe");
      if (probe === "short-circuit") {
        const headersOut = { "Content-Type": "application/json" };
        const bodyOut = JSON.stringify({ plugin: PLUGIN_ID, probe: "ok" });
        return {
          action: "short_circuit",
          status: 200,
          headers: headersOut,
          body: bodyOut,
          response: {
            statusCode: 200,
            headers: headersOut,
            body: bodyOut,
          },
        };
      }
      return { action: "continue" };
    }

    case "harness.beforeTurn": {
      stats.turnsStarted += 1;
      if (!config.tagPrompt) {
        return { action: "continue" };
      }
      const turnId = String(payload.turnId ?? payload.TurnID ?? "unknown");
      const prefix = config.promptPrefix || "[TurnAuditor]";
      const note = `${prefix} TurnAuditor active (turn=${turnId})`;
      const prevExtra =
        typeof payload.extraSystemPrompt === "string"
          ? payload.extraSystemPrompt
          : typeof payload.ExtraSystemPrompt === "string"
            ? payload.ExtraSystemPrompt
            : "";
      const nextExtra = prevExtra.length > 0 ? `${prevExtra}\n${note}` : note;
      const prevMeta = isPlainObject(payload.metadata) ? payload.metadata : isPlainObject(payload.Metadata) ? payload.Metadata : {};
      return {
        action: "continue",
        payload: {
          ...payload,
          extraSystemPrompt: nextExtra,
          metadata: {
            ...prevMeta,
            audited: true,
            auditorPrefix: prefix,
          },
        },
      };
    }

    case "harness.beforeToolCall": {
      const toolName = String(payload.toolName ?? payload.ToolName ?? "");
      const rawInput = payload.input ?? payload.Input;
      let serializedInput = "";
      if (typeof rawInput === "string") {
        serializedInput = rawInput;
      } else if (rawInput !== undefined) {
        try {
          serializedInput = JSON.stringify(rawInput);
        } catch {
          serializedInput = String(rawInput);
        }
      }
      const haystack = `${toolName}\n${serializedInput}`;
      for (const pattern of config.blockedToolPatterns) {
        if (pattern.length > 0 && haystack.includes(pattern)) {
          stats.blockedTools += 1;
          return {
            action: "abort",
            reason: `Blocked by Turn Auditor policy: matches forbidden pattern "${pattern}"`,
          };
        }
      }
      return { action: "continue" };
    }

    case "harness.afterToolCall": {
      stats.toolCalls += 1;
      const hasLowerOutput = typeof payload.output === "string";
      const hasUpperOutput = !hasLowerOutput && typeof payload.Output === "string";
      const output = hasLowerOutput ? payload.output : hasUpperOutput ? payload.Output : null;
      if (output !== null) {
        let redacted = output;
        let changed = false;
        for (const pattern of config.redactPatterns) {
          if (pattern.length > 0 && redacted.includes(pattern)) {
            redacted = redacted.split(pattern).join(REDACTION_MARKER);
            changed = true;
          }
        }
        if (changed) {
          stats.redactions += 1;
          const updatedPayload = { ...payload, output: redacted };
          if (hasUpperOutput) {
            updatedPayload.Output = redacted;
          }
          return {
            action: "continue",
            payload: updatedPayload,
          };
        }
      }
      return { action: "continue" };
    }

    case "harness.afterTurn": {
      stats.turnsCompleted += 1;
      const turnId = String(payload.turnId ?? payload.TurnID ?? "");
      const status = String(payload.status ?? payload.Status ?? "");
      const projectId = typeof payload.projectId === "string" ? payload.projectId : typeof payload.ProjectID === "string" ? payload.ProjectID : undefined;
      const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : typeof payload.SessionID === "string" ? payload.SessionID : undefined;
      emitMetrics({ projectId, sessionId, lastTurnId: turnId, status });
      return { action: "continue" };
    }

    default:
      return { action: "continue" };
  }
}

function handleRpc(params) {
  const rpcMethod = typeof params?.method === "string" ? params.method : "";
  switch (rpcMethod) {
    case "getStats":
      return {
        stats: { ...stats },
        eventCounts: { ...eventCounts },
        recentEvents: [...recentEvents],
        config: cloneConfig(config),
      };

    case "resetStats":
      stats = createInitialStats();
      eventCounts = {};
      recentEvents = [];
      emitMetrics({ lastTurnId: "", status: "reset" });
      return { stats: { ...stats } };

    default: {
      const err = new Error(`Method not found: ${rpcMethod}`);
      err.rpcCode = -32601;
      throw err;
    }
  }
}

function handleEventDeliver(params) {
  const ev = isPlainObject(params?.event) ? params.event : isPlainObject(params) ? params : null;
  if (!ev) return;

  const evType = typeof ev.type === "string" ? ev.type : "unknown";
  stats.eventsReceived += 1;
  eventCounts[evType] = (eventCounts[evType] ?? 0) + 1;

  const record = {
    eventId: typeof ev.eventId === "string" ? ev.eventId : "",
    seq: typeof ev.seq === "number" ? ev.seq : 0,
    type: evType,
    source: typeof ev.source === "string" ? ev.source : "",
    timestamp: typeof ev.timestamp === "string" ? ev.timestamp : new Date().toISOString(),
    payload: summarizeValue(ev.payload),
  };
  if (typeof ev.projectId === "string" && ev.projectId.length > 0) {
    record.projectId = ev.projectId;
  }
  if (typeof ev.sessionId === "string" && ev.sessionId.length > 0) {
    record.sessionId = ev.sessionId;
  }

  recentEvents.push(record);
  if (recentEvents.length > MAX_RECENT_EVENTS) {
    recentEvents.shift();
  }

  if (evType === "harness.tool.executed") {
    const payloadObj = isPlainObject(ev.payload) ? ev.payload : {};
    const turnId = payloadObj.turnId !== undefined && payloadObj.turnId !== null ? String(payloadObj.turnId) : "";
    const status = payloadObj.isError ? "tool_error" : "tool_ok";
    emitMetrics({
      projectId: record.projectId,
      sessionId: record.sessionId,
      lastTurnId: turnId,
      status,
    });
  }
}

function applyConfigUpdate(params) {
  const patch = isPlainObject(params?.config) ? params.config : isPlainObject(params) ? params : null;
  if (patch) {
    config = mergeConfig(config, patch);
  }
}

function exitCleanlyAfterResponse(id) {
  if (shuttingDown) return;
  shuttingDown = true;
  const fallbackTimer = setTimeout(() => {
    process.exit(0);
  }, 100);
  fallbackTimer.unref();
  const payload = `${JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } })}\n`;
  process.stdout.write(payload, () => {
    clearTimeout(fallbackTimer);
    process.exit(0);
  });
}

function handleRequest(id, method, params) {
  try {
    switch (method) {
      case "plugin/initialize": {
        if (typeof params?.dataDir === "string" && params.dataDir.length > 0) {
          dataDir = params.dataDir;
        }
        if (isPlainObject(params?.config)) {
          config = mergeConfig(config, params.config);
        }
        sendResponse(id, { ok: true, dataDir });
        return;
      }

      case "config/update": {
        applyConfigUpdate(params);
        sendResponse(id, { ok: true });
        return;
      }

      case "plugin/shutdown": {
        exitCleanlyAfterResponse(id);
        return;
      }

      case "middleware/invoke": {
        const result = handleMiddlewareInvoke(params);
        sendResponse(id, result);
        return;
      }

      case "rpc/handle": {
        const result = handleRpc(params);
        sendResponse(id, result);
        return;
      }

      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    const code = typeof err?.rpcCode === "number" ? err.rpcCode : -32603;
    const message = err instanceof Error ? err.message : String(err);
    sendError(id, code, message);
  }
}

function handleNotification(method, params) {
  switch (method) {
    case "event/deliver":
      handleEventDeliver(params);
      return;
    case "config/update":
      applyConfigUpdate(params);
      return;
    case "plugin/shutdown":
      if (!shuttingDown) {
        shuttingDown = true;
        process.exit(0);
      }
      return;
    default:
      return;
  }
}

function processLine(line) {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (err) {
    logMessage("error", `Invalid JSON-RPC frame: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (!isPlainObject(msg) || typeof msg.method !== "string") {
    if (isPlainObject(msg) && Object.hasOwn(msg, "id") && msg.id !== undefined && msg.id !== null) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined && msg.id !== null;
  if (hasId) {
    handleRequest(msg.id, msg.method, msg.params);
  } else {
    handleNotification(msg.method, msg.params);
  }
}

let lineBuffer = "";
process.stdin.setEncoding("utf8");

process.stdin.on("data", (chunk) => {
  lineBuffer += chunk;
  let newlineIdx = lineBuffer.indexOf("\n");
  while (newlineIdx !== -1) {
    const line = lineBuffer.slice(0, newlineIdx);
    lineBuffer = lineBuffer.slice(newlineIdx + 1);
    processLine(line);
    newlineIdx = lineBuffer.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  if (lineBuffer.trim().length > 0) {
    processLine(lineBuffer);
    lineBuffer = "";
  }
  if (!shuttingDown) {
    process.exit(0);
  }
});

process.on("SIGTERM", () => {
  if (!shuttingDown) {
    shuttingDown = true;
    process.exit(0);
  }
});

process.on("SIGINT", () => {
  if (!shuttingDown) {
    shuttingDown = true;
    process.exit(0);
  }
});

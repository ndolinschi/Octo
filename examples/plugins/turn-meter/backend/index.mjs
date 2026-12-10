// Zero-dependency Node ESM JSON-RPC 2.0 backend for the turn-meter example plugin.
// Speaks NDJSON on stdin/stdout (never write log output to stdout).

const DEFAULT_MAX_RECENT = 50;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampMaxRecent(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.min(Math.floor(value), 500);
  }
  return DEFAULT_MAX_RECENT;
}

let config = { maxRecent: DEFAULT_MAX_RECENT };
let stats = createStats();
let byTool = Object.create(null);
let recent = [];
let shuttingDown = false;

function createStats() {
  return {
    turnsStarted: 0,
    turnsCompleted: 0,
    toolCalls: 0,
    toolErrors: 0,
    totalToolDurationMs: 0,
  };
}

function writeFrame(frame) {
  return process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function sendResponse(id, result) {
  return writeFrame({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  return writeFrame({ jsonrpc: "2.0", id, error: { code, message } });
}

function sendLog(level, message) {
  writeFrame({ jsonrpc: "2.0", method: "log", params: { level, message } });
}

function applyConfig(raw) {
  if (!isPlainObject(raw)) return;
  if (raw.maxRecent !== undefined) {
    config.maxRecent = clampMaxRecent(raw.maxRecent);
    if (recent.length > config.maxRecent) {
      recent = recent.slice(recent.length - config.maxRecent);
    }
  }
}

function loadEnvConfig() {
  const raw = process.env.OCTO_PLUGIN_CONFIG;
  if (!raw) return;
  try {
    applyConfig(JSON.parse(raw));
  } catch {
    // Ignore invalid env JSON; plugin/initialize supplies parsed config.
  }
}

loadEnvConfig();

function handleEventDeliver(params) {
  const ev = isPlainObject(params?.event) ? params.event : isPlainObject(params) ? params : null;
  if (!ev || typeof ev.type !== "string") return;

  switch (ev.type) {
    case "harness.turn.started":
      stats.turnsStarted += 1;
      break;
    case "harness.turn.completed":
      stats.turnsCompleted += 1;
      break;
    case "harness.tool.executed": {
      const payload = isPlainObject(ev.payload) ? ev.payload : {};
      const toolName = typeof payload.toolName === "string" && payload.toolName.length > 0 ? payload.toolName : "unknown";
      const isError = Boolean(payload.isError);
      const durationMs = typeof payload.durationMs === "number" && Number.isFinite(payload.durationMs) ? Math.max(0, Math.round(payload.durationMs)) : 0;
      const source = typeof payload.source === "string" ? payload.source : "";

      stats.toolCalls += 1;
      if (isError) stats.toolErrors += 1;
      stats.totalToolDurationMs += durationMs;

      if (!byTool[toolName]) {
        byTool[toolName] = { calls: 0, errors: 0, totalDurationMs: 0 };
      }
      byTool[toolName].calls += 1;
      if (isError) byTool[toolName].errors += 1;
      byTool[toolName].totalDurationMs += durationMs;

      recent.push({ toolName, isError, durationMs, source });
      if (recent.length > config.maxRecent) {
        recent.shift();
      }
      break;
    }
    default:
      break;
  }
}

function handleToolCall(params) {
  const name = typeof params?.name === "string" ? params.name : "";
  const input = isPlainObject(params?.input) ? params.input : {};

  switch (name) {
    case "stats": {
      const counts = {};
      for (const [toolName, info] of Object.entries(byTool)) {
        counts[toolName] = info.calls;
      }
      const output = {
        ...stats,
        byTool: counts,
      };
      if (input.includeRecent === true) {
        output.recent = recent.map((item) => ({ ...item }));
      }
      return { output, isError: false };
    }

    case "topTools": {
      const limit =
        typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
          ? Math.min(Math.floor(input.limit), 100)
          : 5;
      const ranked = Object.entries(byTool)
        .map(([toolName, info]) => ({
          name: toolName,
          calls: info.calls,
          errors: info.errors,
          avgDurationMs: info.calls > 0 ? Math.round((info.totalDurationMs / info.calls) * 100) / 100 : 0,
        }))
        .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
        .slice(0, limit);
      return { output: { tools: ranked }, isError: false };
    }

    case "reset": {
      stats = createStats();
      byTool = Object.create(null);
      recent = [];
      return { output: { reset: true }, isError: false };
    }

    default:
      return { output: `unknown tool "${name}"`, isError: true };
  }
}

function shutdownAfterResponse(id) {
  if (shuttingDown) return;
  shuttingDown = true;
  const timer = setTimeout(() => process.exit(0), 100);
  timer.unref();
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } })}\n`, () => {
    clearTimeout(timer);
    process.exit(0);
  });
}

function handleRequest(id, method, params) {
  try {
    switch (method) {
      case "plugin/initialize":
        if (isPlainObject(params?.config)) {
          applyConfig(params.config);
        }
        sendResponse(id, { ok: true });
        return;
      case "config/update":
        applyConfig(isPlainObject(params?.config) ? params.config : params);
        sendResponse(id, { ok: true });
        return;
      case "tool/call":
        sendResponse(id, handleToolCall(params));
        return;
      case "plugin/shutdown":
        shutdownAfterResponse(id);
        return;
      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

function handleNotification(method, params) {
  switch (method) {
    case "event/deliver":
      handleEventDeliver(params);
      return;
    case "config/update":
      applyConfig(isPlainObject(params?.config) ? params.config : params);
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
    sendLog("error", `Invalid JSON-RPC line: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (!isPlainObject(msg) || typeof msg.method !== "string") {
    if (isPlainObject(msg) && msg.id !== undefined && msg.id !== null) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  if (msg.id !== undefined && msg.id !== null) {
    handleRequest(msg.id, msg.method, msg.params);
  } else {
    handleNotification(msg.method, msg.params);
  }
}

let lineBuffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  lineBuffer += chunk;
  let idx = lineBuffer.indexOf("\n");
  while (idx !== -1) {
    const line = lineBuffer.slice(0, idx);
    lineBuffer = lineBuffer.slice(idx + 1);
    processLine(line);
    idx = lineBuffer.indexOf("\n");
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

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (!shuttingDown) {
      shuttingDown = true;
      process.exit(0);
    }
  });
}

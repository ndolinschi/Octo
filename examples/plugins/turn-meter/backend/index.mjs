// Zero-dependency Node ESM JSON-RPC 2.0 backend for the turn-meter example plugin.
// Speaks NDJSON on stdin/stdout (never write log output to stdout).

import { applyConfig, handleEventDeliver, handleToolCall, isPlainObject } from "./stats.mjs";

let shuttingDown = false;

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

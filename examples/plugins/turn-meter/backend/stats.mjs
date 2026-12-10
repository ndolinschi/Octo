// Turn and tool counters for the turn-meter backend: config, event accounting and the tool handlers.
// Pure state; no I/O except reading OCTO_PLUGIN_CONFIG once at load.

const DEFAULT_MAX_RECENT = 50;

export function isPlainObject(value) {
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

function createStats() {
  return {
    turnsStarted: 0,
    turnsCompleted: 0,
    toolCalls: 0,
    toolErrors: 0,
    totalToolDurationMs: 0,
  };
}

export function applyConfig(raw) {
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

export function handleEventDeliver(params) {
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

export function handleToolCall(params) {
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

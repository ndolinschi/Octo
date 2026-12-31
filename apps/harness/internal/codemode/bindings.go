package codemode

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

type bindingEntry struct {
	id         string
	methodName string // e.g. octo.fs.read or plugins.turnMeter.stats
	rawName    string
	toolKind   ToolKind
	pluginID   string
	toolName   string
	jsonResult bool
}

type bindingPlan struct {
	entries   map[string]bindingEntry
	bootstrap string
}

// buildBindingPlan compiles the allowlisted Go binding table and the trusted
// JS bootstrap script that exposes deeply frozen `octo`, `plugins`, and
// `console` globals while removing raw host hooks from `globalThis`.
func buildBindingPlan(builtins []ToolDescriptor, plugins []PluginTool) bindingPlan {
	entries := make(map[string]bindingEntry)
	var b strings.Builder

	b.WriteString(`(() => {
  "use strict";
  const __call = globalThis.__octo_call;
  const __log = globalThis.__octo_log;
  delete globalThis.__octo_call;
  delete globalThis.__octo_log;

  const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  const deepFreeze = (obj) => {
    if (!obj || typeof obj !== "object") return obj;
    Object.freeze(obj);
    for (const k of Object.keys(obj)) deepFreeze(obj[k]);
    return obj;
  };
  const decodeEnvelope = (raw) => {
    if (typeof raw !== "string" || raw.length === 0) return "";
    const tag = raw[0];
    const body = raw.slice(1);
    if (tag === "j") {
      try { return JSON.parse(body); } catch { return body; }
    }
    return body;
  };
  const invoke = async (bindingId, argsObj) => {
    const payload = JSON.stringify(argsObj === undefined ? {} : argsObj);
    const res = __call(bindingId, payload);
    return decodeEnvelope(res);
  };
  const makeObj = (id) => async (input) => invoke(id, isPlain(input) ? input : {});
  const makePos1 = (id, key, optional) => async (first, opts) => {
    if (isPlain(first) && opts === undefined) return invoke(id, first);
    const obj = isPlain(opts) ? { ...opts } : {};
    if (first !== undefined) obj[key] = first;
    else if (!optional) obj[key] = "";
    return invoke(id, obj);
  };
  const makePos2 = (id, k1, k2) => async (a1, a2, opts) => {
    if (isPlain(a1) && a2 === undefined && opts === undefined) return invoke(id, a1);
    const obj = isPlain(opts) ? { ...opts } : {};
    if (a1 !== undefined) obj[k1] = a1;
    if (a2 !== undefined) obj[k2] = a2;
    return invoke(id, obj);
  };

  const octo = {};
`)

	// Group built-in bindings deterministically.
	byNS := make(map[string][]ToolDescriptor)
	for _, d := range builtins {
		if d.Name == "" || d.Name == ToolRunCode {
			continue
		}
		ns := "tools"
		if spec, ok := builtinSpecs[d.Name]; ok {
			ns = spec.namespace
		}
		byNS[ns] = append(byNS[ns], d)
	}
	nsOrder := []string{"fs", "shell", "web", "notes", "memory", "agents", "input", "tools"}
	for _, ns := range nsOrder {
		defs := byNS[ns]
		if len(defs) == 0 {
			continue
		}
		slices.SortFunc(defs, func(a, b ToolDescriptor) int {
			return strings.Compare(builtinMethodName(a.Name), builtinMethodName(b.Name))
		})
		fmt.Fprintf(&b, "  octo[%q] = {\n", ns)
		for _, d := range defs {
			method := builtinMethodName(d.Name)
			bindID := "b:" + d.Name
			spec, known := builtinSpecs[d.Name]
			apiMethod := fmt.Sprintf("octo.%s.%s", ns, method)
			if ns == "tools" && !known {
				apiMethod = fmt.Sprintf("octo.tools.%s", method)
			}
			entry := bindingEntry{
				id:         bindID,
				methodName: apiMethod,
				rawName:    d.Name,
				toolKind:   ToolKindFor(d.Name),
				jsonResult: !known || spec.jsonResult,
			}
			entries[bindID] = entry

			switch {
			case !known || spec.mode == argObject:
				fmt.Fprintf(&b, "    %q: makeObj(%q),\n", method, bindID)
			case spec.mode == argPos1Opt:
				fmt.Fprintf(&b, "    %q: makePos1(%q, %q, false),\n", method, bindID, spec.pos1)
			case spec.mode == argPos1OptZero:
				fmt.Fprintf(&b, "    %q: makePos1(%q, %q, true),\n", method, bindID, spec.pos1)
			case spec.mode == argPos2Opt:
				fmt.Fprintf(&b, "    %q: makePos2(%q, %q, %q),\n", method, bindID, spec.pos1, spec.pos2)
			}
		}
		b.WriteString("  };\n")
	}

	b.WriteString("  const plugins = {};\n")
	for _, rp := range ResolvePluginNamespaces(plugins) {
		fmt.Fprintf(&b, "  plugins[%q] = {\n", rp.Namespace)
		for _, pt := range rp.Tools {
			bindID := "p:" + rp.PluginID + ":" + pt.ToolName
			entries[bindID] = bindingEntry{
				id:         bindID,
				methodName: fmt.Sprintf("plugins.%s.%s", rp.Namespace, pt.ToolName),
				rawName:    "plugin:" + rp.PluginID + ":" + pt.ToolName,
				toolKind:   ToolKindOther,
				pluginID:   rp.PluginID,
				toolName:   pt.ToolName,
				jsonResult: true,
			}
			fmt.Fprintf(&b, "    %q: makeObj(%q),\n", pt.ToolName, bindID)
		}
		b.WriteString("  };\n")
	}

	b.WriteString(`
  const formatArg = (v) => {
    if (typeof v === "string") return v;
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (v instanceof Error) return v.stack || (v.name + ": " + v.message);
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  const emitLog = (level, args) => {
    const parts = [];
    for (let i = 0; i < args.length; i++) parts.push(formatArg(args[i]));
    __log(level, parts.join(" "));
  };
  const consoleObj = {
    log: (...args) => emitLog("log", args),
    warn: (...args) => emitLog("warn", args),
    error: (...args) => emitLog("error", args),
  };

  Object.defineProperty(globalThis, "octo", { value: deepFreeze(octo), writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, "plugins", { value: deepFreeze(plugins), writable: false, configurable: false, enumerable: true });
  Object.defineProperty(globalThis, "console", { value: deepFreeze(consoleObj), writable: false, configurable: false, enumerable: true });
})();
`)

	return bindingPlan{entries: entries, bootstrap: b.String()}
}

func normalizeArgsJSON(raw string) json.RawMessage {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "null" || !json.Valid([]byte(trimmed)) {
		return json.RawMessage(`{}`)
	}
	return json.RawMessage(trimmed)
}

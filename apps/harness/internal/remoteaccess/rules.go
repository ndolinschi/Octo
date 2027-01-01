package remoteaccess

import "strings"

// Class is what a request through the tunnel listener needs from a device.
type Class string

const (
	// ClassDeny is never allowed for a device (local only).
	ClassDeny Class = "deny"
	// ClassRead is always allowed for an active device.
	ClassRead Class = "read"
	// ClassSend, ClassAnswer and ClassStop each need the permission of that name (HARNESS_REMOTE_ALLOW) and a device
	// that is not read-only.
	ClassSend   Class = "send"
	ClassAnswer Class = "answer"
	ClassStop   Class = "stop"
	// ClassWorkspace is allowed only on the local network listener (TransportLAN) from a private/LAN peer
	// for an active, non-read-only device with FullWorkspace enabled. Never allowed over a public tunnel.
	ClassWorkspace Class = "workspace"
)

type rule struct {
	method  string // "*" = any
	pattern string // segments; "*" one segment, "**" one or more
	class   Class
}

// rules is the allow-list of the remote listener, first match wins. Anything that matches no rule is denied, so a
// route added to the bridge later is closed through remote access until it is classified here
// (TestEveryBridgeRouteIsClassified reads the bridge's route table and fails for an unclassified one).
var rules = []rule{
	// Local only, whatever the method or transport.
	{"*", "/v1/settings", ClassDeny},
	{"*", "/v1/diagnostics", ClassDeny},
	{"*", "/v1/fs/**", ClassDeny},
	{"*", "/v1/remote", ClassDeny},
	{"*", "/v1/remote/**", ClassDeny},
	{"*", "/v1/providers/**", ClassDeny},
	{"*", "/v1/extensions", ClassDeny},
	{"*", "/v1/extensions/**", ClassDeny},
	{"POST", "/v1/modes", ClassDeny},
	{"*", "/v1/modes/**", ClassDeny},
	{"*", "/mcp", ClassDeny},
	{"*", "/mcp/**", ClassDeny},
	{"POST", "/v1/projects", ClassDeny},
	{"PATCH", "/v1/projects/*", ClassDeny},
	{"DELETE", "/v1/projects/*", ClassDeny},
	{"*", "/v1/projects/*/secrets", ClassDeny},
	{"*", "/v1/projects/*/secrets/**", ClassDeny},
	{"*", "/v1/projects/*/browser", ClassDeny},
	{"*", "/v1/projects/*/browser/**", ClassDeny},
	{"DELETE", "/v1/projects/*/sessions", ClassDeny},
	{"POST", "/v1/projects/*/sessions/import", ClassDeny},
	{"DELETE", "/v1/sessions", ClassDeny},
	{"GET", "/v1/sessions/importable", ClassDeny},
	{"DELETE", "/v1/projects/*/approval-rules/*", ClassDeny},
	// Bots: creating/deleting bots, editing settings/schedules/skills, rotating webhooks, computer mutations, and inbound webhooks are local only.
	{"POST", "/v1/bots", ClassDeny},
	{"POST", "/v1/bots/bootstrap", ClassDeny},
	{"PATCH", "/v1/bots/settings", ClassDeny},
	{"PATCH", "/v1/bots/*", ClassDeny},
	{"DELETE", "/v1/bots/*", ClassDeny},
	{"POST", "/v1/bots/*/routines", ClassDeny},
	{"DELETE", "/v1/bots/*/routines/*", ClassDeny},
	{"POST", "/v1/bots/*/routines/*/rotate-webhook", ClassDeny},
	{"POST", "/v1/bots/*/library", ClassDeny},
	{"DELETE", "/v1/bots/*/library/*", ClassDeny},
	{"POST", "/v1/bots/computer/wake", ClassDeny},
	{"POST", "/v1/bots/computer/reset-temp", ClassDeny},
	{"POST", "/v1/bot-skills", ClassDeny},
	{"PATCH", "/v1/bot-skills/*", ClassDeny},
	{"DELETE", "/v1/bot-skills/*", ClassDeny},
	{"*", "/v1/webhooks/**", ClassDeny},

	// Workspace: full interactive workspace on trusted LAN only (opt-in per device).
	{"*", "/v1/projects/*/lsp", ClassWorkspace},
	{"*", "/v1/projects/*/lsp/**", ClassWorkspace},
	{"*", "/v1/projects/*/commands/**", ClassWorkspace},
	{"POST", "/v1/projects/*/runs", ClassWorkspace},
	{"POST", "/v1/projects/*/runs/**", ClassWorkspace},
	{"*", "/v1/projects/*/processes", ClassWorkspace},
	{"*", "/v1/projects/*/processes/**", ClassWorkspace},
	{"*", "/v1/projects/*/terminals", ClassWorkspace},
	{"*", "/v1/projects/*/terminals/**", ClassWorkspace},
	{"POST", "/v1/projects/*/complete", ClassWorkspace},
	{"PUT", "/v1/projects/*/files/content", ClassWorkspace},
	{"POST", "/v1/projects/*/files/mkdir", ClassWorkspace},
	{"POST", "/v1/projects/*/files/rename", ClassWorkspace},
	{"DELETE", "/v1/projects/*/files/entry", ClassWorkspace},
	{"POST", "/v1/projects/*/changes/*/revert", ClassWorkspace},
	{"POST", "/v1/projects/*/rewind", ClassWorkspace},
	{"POST", "/v1/projects/*/compact", ClassWorkspace},
	{"POST", "/v1/projects/*/clear", ClassWorkspace},
	{"POST", "/v1/projects/*/sessions/*/rewind", ClassWorkspace},
	{"POST", "/v1/projects/*/sessions/*/compact", ClassWorkspace},
	{"POST", "/v1/projects/*/sessions/*/clear", ClassWorkspace},
	{"*", "/v1/projects/*/facts", ClassWorkspace},
	{"*", "/v1/projects/*/facts/**", ClassWorkspace},
	{"PUT", "/v1/projects/*/memory/**", ClassWorkspace},
	{"DELETE", "/v1/projects/*/memory/**", ClassWorkspace},
	{"POST", "/v1/projects/*/notes", ClassWorkspace},
	{"PATCH", "/v1/projects/*/notes/*", ClassWorkspace},
	{"DELETE", "/v1/projects/*/notes/*", ClassWorkspace},
	{"PATCH", "/v1/projects/*/sessions/*", ClassWorkspace},
	{"DELETE", "/v1/projects/*/sessions/*", ClassWorkspace},
	{"POST", "/v1/projects/*/reviews", ClassWorkspace},
	{"POST", "/v1/projects/*/reviews/**", ClassWorkspace},
	{"PATCH", "/v1/projects/*/reviews/**", ClassWorkspace},
	{"DELETE", "/v1/projects/*/reviews/**", ClassWorkspace},
	{"DELETE", "/v1/projects/*/review-workspace", ClassWorkspace},
	{"POST", "/v1/projects/*/sessions/*/worktree", ClassWorkspace},
	{"POST", "/v1/projects/*/branches/switch", ClassWorkspace},

	// Send: messages and what shapes them.
	{"POST", "/v1/projects/*/messages", ClassSend},
	{"POST", "/v1/projects/*/attachments", ClassSend},
	{"POST", "/v1/projects/*/side", ClassSend},
	{"POST", "/v1/projects/*/side/stop", ClassSend},
	{"DELETE", "/v1/projects/*/side", ClassSend},
	{"DELETE", "/v1/projects/*/queue", ClassSend},
	{"POST", "/v1/projects/*/queue/resume", ClassSend},
	{"PATCH", "/v1/projects/*/queue/*", ClassSend},
	{"DELETE", "/v1/projects/*/queue/*", ClassSend},
	{"POST", "/v1/projects/*/queue/*/send-now", ClassSend},
	{"DELETE", "/v1/projects/*/sessions/*/queue", ClassSend},
	{"POST", "/v1/projects/*/sessions/*/queue/resume", ClassSend},
	{"PATCH", "/v1/projects/*/sessions/*/queue/*", ClassSend},
	{"DELETE", "/v1/projects/*/sessions/*/queue/*", ClassSend},
	{"POST", "/v1/projects/*/sessions/*/queue/*/send-now", ClassSend},
	{"POST", "/v1/projects/*/sessions", ClassSend},
	{"POST", "/v1/projects/*/sessions/*/messages", ClassSend},
	{"POST", "/v1/projects/*/sessions/*/resume", ClassSend},
	{"POST", "/v1/projects/*/sessions/*/default", ClassSend},
	{"PUT", "/v1/projects/*/mode", ClassSend},
	{"PUT", "/v1/projects/*/sessions/*/mode", ClassSend},
	{"POST", "/v1/bots/*/messages", ClassSend},
	{"POST", "/v1/bots/*/routines/*/test", ClassSend},
	{"PATCH", "/v1/bots/*/routines/*", ClassSend},
	{"PATCH", "/v1/bots/*/library/*", ClassSend},

	// Answer: approvals, forms, plans.
	{"POST", "/v1/projects/*/approvals/*", ClassAnswer},
	{"POST", "/v1/projects/*/inputs/*", ClassAnswer},
	{"POST", "/v1/projects/*/plans/*/approve", ClassAnswer},

	// Stop.
	{"POST", "/v1/projects/*/cancel", ClassStop},
	{"POST", "/v1/projects/*/sessions/*/stop", ClassStop},
	{"POST", "/v1/bots/*/stop", ClassStop},

	// Read.
	{"GET", "/v1/config", ClassRead},
	{"GET", "/v1/tool-guard/blocked", ClassRead},
	{"GET", "/v1/evidence", ClassRead},
	{"GET", "/v1/evidence/verify", ClassRead},
	{"GET", "/v1/plugins", ClassRead},
	{"GET", "/v1/providers", ClassRead},
	{"GET", "/v1/modes", ClassRead},
	{"GET", "/v1/usage", ClassRead},
	{"GET", "/v1/limits", ClassRead},
	{"GET", "/v1/sessions", ClassRead},
	{"GET", "/v1/search", ClassRead},
	{"GET", "/v1/projects", ClassRead},
	{"GET", "/v1/projects/*", ClassRead},
	{"GET", "/v1/projects/*/**", ClassRead},
	{"GET", "/v1/bots", ClassRead},
	{"GET", "/v1/bots/*", ClassRead},
	{"GET", "/v1/bots/*/**", ClassRead},
	{"GET", "/v1/bot-skills", ClassRead},
}

// Classify says what a request needs. explicit is false when no rule matched (the request is then denied).
func Classify(method, path string) (c Class, explicit bool) {
	segs := split(path)
	for _, r := range rules {
		if r.method != "*" && r.method != method {
			continue
		}
		if match(split(r.pattern), segs) {
			return r.class, true
		}
	}
	return ClassDeny, false
}

func split(p string) []string {
	p = strings.Trim(p, "/")
	if p == "" {
		return nil
	}
	return strings.Split(p, "/")
}

func match(pat, segs []string) bool {
	for i, p := range pat {
		if p == "**" {
			return len(segs) > i
		}
		if i >= len(segs) || (p != "*" && p != segs[i]) || segs[i] == "" {
			return false
		}
	}
	return len(pat) == len(segs)
}

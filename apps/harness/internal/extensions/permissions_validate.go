package extensions

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
)

const maxFrontendScanBytes = 2 << 20

type sdkPermRule struct {
	perm       string
	capability string
	pattern    *regexp.Regexp
}

var frontendSDKPermRules = []sdkPermRule{
	{
		perm:       PermEventsSubscribe,
		capability: "sdk.events.subscribe",
		pattern:    regexp.MustCompile(`\.events\s*(?:\?\.)?\s*\.subscribe\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermEventsEmit,
		capability: "sdk.events.emit",
		pattern:    regexp.MustCompile(`\.events\s*(?:\?\.)?\s*\.emit\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermUISlots,
		capability: "sdk.slots.register",
		pattern:    regexp.MustCompile(`\.slots\s*(?:\?\.)?\s*\.register\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermUIPanel,
		capability: "sdk.slots.registerPanel",
		pattern:    regexp.MustCompile(`\.slots\s*(?:\?\.)?\s*\.registerPanel\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermUIToast,
		capability: "sdk.ui.toast",
		pattern:    regexp.MustCompile(`\.ui\s*(?:\?\.)?\s*\.toast\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermUIPanel,
		capability: "sdk.ui.openPanel/closePanel",
		pattern:    regexp.MustCompile(`\.ui\s*(?:\?\.)?\s*\.(?:openPanel|closePanel)\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermRPCHandle,
		capability: "sdk.api.callRpc",
		pattern:    regexp.MustCompile(`\.api\s*(?:\?\.)?\s*\.callRpc\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermConfigRead,
		capability: "sdk.api.getConfig",
		pattern:    regexp.MustCompile(`\.api\s*(?:\?\.)?\s*\.getConfig\s*(?:\?\.)?\s*\(`),
	},
	{
		perm:       PermConfigWrite,
		capability: "sdk.api.setConfig",
		pattern:    regexp.MustCompile(`\.api\s*(?:\?\.)?\s*\.setConfig\s*(?:\?\.)?\s*\(`),
	},
}

// ValidatePermissions checks that every manifest capability and statically
// referenced frontend SDK call has its required permission declared in m.
// Returns a slice of human-readable missing-permission descriptions (empty when valid).
func ValidatePermissions(m Manifest, rootDir string) []string {
	var errs []string
	seen := map[string]bool{}
	add := func(msg string) {
		if !seen[msg] {
			seen[msg] = true
			errs = append(errs, msg)
		}
	}

	if len(m.SubscribedEvents) > 0 && !m.HasPermission(PermEventsSubscribe) {
		add(fmt.Sprintf("subscribedEvents requires %q permission", PermEventsSubscribe))
	}
	for _, h := range m.MiddlewareHooks {
		req := "middleware:" + h.Hook
		if !m.HasPermission(req) {
			add(fmt.Sprintf("middleware hook %q requires %q permission", h.Hook, req))
		}
		if h.FailMode == middleware.FailClosed && !m.HasPermission(PermMiddlewareHardGate) {
			add(fmt.Sprintf("middleware hook %q with failMode \"closed\" requires %q permission", h.Hook, PermMiddlewareHardGate))
		}
	}
	if len(m.Tools) > 0 && !m.HasPermission(PermToolsProvide) {
		add(fmt.Sprintf("tools requires %q permission", PermToolsProvide))
	}
	if m.Frontend != nil {
		if len(m.Frontend.Slots) > 0 && !m.HasPermission(PermUISlots) {
			add(fmt.Sprintf("frontend.slots requires %q permission", PermUISlots))
		}
		if len(m.Frontend.Panels) > 0 && !m.HasPermission(PermUIPanel) {
			add(fmt.Sprintf("frontend.panels requires %q permission", PermUIPanel))
		}
		if rootDir != "" && m.Frontend.Entry != "" {
			for _, msg := range scanFrontendEntryPermissions(m, rootDir) {
				add(msg)
			}
		}
	}
	return errs
}

func scanFrontendEntryPermissions(m Manifest, rootDir string) []string {
	cleanEntry, err := cleanSubpath(m.Frontend.Entry, "frontend/")
	if err != nil {
		return nil
	}
	target := filepath.Join(rootDir, filepath.FromSlash(cleanEntry))
	fi, err := os.Stat(target)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxFrontendScanBytes {
		return nil
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return nil
	}
	code := stripJSComments(string(raw))
	var out []string
	for _, rule := range frontendSDKPermRules {
		if m.HasPermission(rule.perm) {
			continue
		}
		if rule.pattern.MatchString(code) {
			out = append(out, fmt.Sprintf("frontend %q calls %s which requires %q permission", m.Frontend.Entry, rule.capability, rule.perm))
		}
	}
	return out
}

// stripJSComments removes // and /* */ comments while preserving string literals
// so commented-out SDK examples never trigger false missing-permission errors.
func stripJSComments(src string) string {
	var b strings.Builder
	b.Grow(len(src))
	n := len(src)
	i := 0
	for i < n {
		c := src[i]
		// Preserve string/template literals verbatim so URLs or regexes inside strings aren't stripped.
		if c == '\'' || c == '"' || c == '`' {
			quote := c
			b.WriteByte(c)
			i++
			for i < n {
				ch := src[i]
				b.WriteByte(ch)
				i++
				if ch == '\\' && i < n {
					b.WriteByte(src[i])
					i++
					continue
				}
				if ch == quote {
					break
				}
			}
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '/' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '*' {
			i += 2
			for i+1 < n && !(src[i] == '*' && src[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
			b.WriteByte(' ')
			continue
		}
		b.WriteByte(c)
		i++
	}
	return b.String()
}

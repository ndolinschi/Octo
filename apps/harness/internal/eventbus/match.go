package eventbus

import "strings"

const maxTopicLen = 256

// ValidPluginTopic reports whether topic is a valid plugin-emitted topic for
// pluginID: it strictly requires the "ext." + pluginID + "." prefix followed by
// a non-empty suffix of [a-zA-Z0-9._-] without "*" or "..".
func ValidPluginTopic(pluginID, topic string) bool {
	if pluginID == "" || !isTopicToken(pluginID) {
		return false
	}
	if len(topic) > maxTopicLen {
		return false
	}
	prefix := "ext." + pluginID + "."
	if !strings.HasPrefix(topic, prefix) {
		return false
	}
	suffix := topic[len(prefix):]
	return isTopicToken(suffix)
}

// ValidTopicPattern reports whether pattern is "*" or a valid exact topic or
// prefix wildcard ("prefix.*").
func ValidTopicPattern(pattern string) bool {
	if pattern == "*" {
		return true
	}
	if pattern == "" || len(pattern) > maxTopicLen {
		return false
	}
	if prefix, ok := strings.CutSuffix(pattern, ".*"); ok {
		return isTopicToken(prefix)
	}
	return isTopicToken(pattern)
}

// Match reports whether topic matches pattern.
func Match(pattern, topic string) bool {
	if pattern == "" || topic == "" {
		return false
	}
	if pattern == "*" {
		return true
	}
	if prefix, ok := strings.CutSuffix(pattern, ".*"); ok {
		return strings.HasPrefix(topic, prefix+".") && len(topic) > len(prefix)+1
	}
	return pattern == topic
}

// MatchAny reports whether topic matches any pattern in patterns.
func MatchAny(patterns []string, topic string) bool {
	for _, p := range patterns {
		if Match(p, topic) {
			return true
		}
	}
	return false
}

func isTopicToken(s string) bool {
	if s == "" || s[0] == '.' || s[len(s)-1] == '.' || strings.Contains(s, "..") {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isTopicChar(s[i]) {
			return false
		}
	}
	return true
}

func isTopicChar(c byte) bool {
	return (c >= 'a' && c <= 'z') ||
		(c >= 'A' && c <= 'Z') ||
		(c >= '0' && c <= '9') ||
		c == '.' || c == '_' || c == '-'
}

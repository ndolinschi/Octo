package limitdetect

import (
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// unixMilliFrom: Unix values this large are milliseconds (JS Date.now()).
const unixMilliFrom = 1e12

func (f *fields) read(raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	var obj map[string]any
	if json.Unmarshal(raw, &obj) != nil {
		return
	}
	f.readObject(obj, 0)
}

func (f *fields) readObject(obj map[string]any, depth int) {
	if depth > 3 {
		return
	}
	if s, ok := obj["errorKind"].(string); ok && f.kind == "" {
		f.kind = s
	}
	if s, ok := obj["message"].(string); ok {
		f.messages = append(f.messages, s)
	}
	if s, ok := obj["type"].(string); ok && f.errorType == "" {
		if s = strings.TrimSpace(s); s != "" && !strings.EqualFold(s, "error") {
			f.errorType = s
		}
	}
	for _, k := range []string{"code", "name", "status", "reason"} {
		if s, ok := obj[k].(string); ok {
			f.codes = append(f.codes, s)
		}
	}
	for _, k := range []string{"statusCode", "status"} {
		if n, ok := obj[k].(float64); ok && f.status == 0 {
			f.status = int(n)
		}
	}
	if rl, ok := obj["rateLimit"].(map[string]any); ok && f.resetsAt == nil {
		f.resetsAt = parseResetsAt(rl["resetsAt"])
	}
	if errObj, ok := obj["error"].(map[string]any); ok {
		if s, ok := errObj["type"].(string); ok && f.errorType == "" {
			f.errorType = strings.TrimSpace(s)
		}
		if s, ok := errObj["message"].(string); ok {
			f.messages = append(f.messages, s)
		}
		f.readObject(errObj, depth+1)
	}
	for _, k := range []string{"data", "error"} {
		if sub, ok := obj[k].(map[string]any); ok {
			f.readObject(sub, depth+1)
		}
	}
}

func parseResetsAt(v any) *time.Time {
	var t time.Time
	switch x := v.(type) {
	case float64:
		if x <= 0 {
			return nil
		}
		t = unixTime(int64(x))
	case string:
		if p, err := time.Parse(time.RFC3339, x); err == nil {
			t = p
		} else if n, err := strconv.ParseInt(x, 10, 64); err == nil && n > 0 {
			t = unixTime(n)
		} else if p2 := parseResetFromText(x, time.Now().UTC()); p2 != nil {
			return p2
		} else {
			return nil
		}
	default:
		return nil
	}
	u := t.UTC()
	return &u
}

func unixTime(n int64) time.Time {
	if n >= unixMilliFrom {
		return time.UnixMilli(n)
	}
	return time.Unix(n, 0)
}

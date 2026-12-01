package bots

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var (
	localTZOnce sync.Once
	localTZName string
)

// LocalTimezone is the IANA name of the machine's local timezone (the harness
// runs on the user's computer), used as the default routine timezone instead of
// UTC (F14). It reads $TZ, then the /etc/localtime link, then /etc/timezone,
// and falls back to "UTC" when none names a zone Go can load.
func LocalTimezone() string {
	localTZOnce.Do(func() { localTZName = detectLocalTimezone() })
	return localTZName
}

func detectLocalTimezone() string {
	candidates := []string{strings.TrimPrefix(strings.TrimSpace(os.Getenv("TZ")), ":")}
	if target, err := filepath.EvalSymlinks("/etc/localtime"); err == nil {
		candidates = append(candidates, zoneFromPath(target))
	}
	if target, err := os.Readlink("/etc/localtime"); err == nil {
		candidates = append(candidates, zoneFromPath(target))
	}
	if b, err := os.ReadFile("/etc/timezone"); err == nil {
		candidates = append(candidates, strings.TrimSpace(string(b)))
	}
	if name := time.Local.String(); name != "Local" {
		candidates = append(candidates, name)
	}
	for _, c := range candidates {
		if validZoneName(c) {
			return c
		}
	}
	return "UTC"
}

// zoneFromPath turns ".../zoneinfo/Europe/Chisinau" into "Europe/Chisinau".
func zoneFromPath(p string) string {
	p = filepath.ToSlash(p)
	if i := strings.LastIndex(p, "zoneinfo/"); i >= 0 {
		return p[i+len("zoneinfo/"):]
	}
	return ""
}

func validZoneName(name string) bool {
	if name == "" || name == "Local" || strings.HasPrefix(name, "/") {
		return false
	}
	_, err := time.LoadLocation(name)
	return err == nil
}

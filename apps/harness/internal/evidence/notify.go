package evidence

import (
	"log/slog"
	"sync/atomic"
)

var appendFailures atomic.Uint64

var appendNotifier func(error)

// SetAppendFailureNotifier logs evidence append failures (harness serve wires slog).
func SetAppendFailureNotifier(fn func(error)) { appendNotifier = fn }

// AppendFailures returns how many append attempts failed since process start.
func AppendFailures() uint64 { return appendFailures.Load() }

func noteAppendFailure(err error) {
	if err == nil {
		return
	}
	appendFailures.Add(1)
	if appendNotifier != nil {
		appendNotifier(err)
		return
	}
	slog.Warn("evidence append failed", "err", err)
}

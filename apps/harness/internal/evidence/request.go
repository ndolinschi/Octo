package evidence

import "sync"

var (
	reqMu    sync.Mutex
	reqActor Actor
)

// BeginRequest scopes evidence metadata to one tool invocation.
func BeginRequest(a Actor) func() {
	reqMu.Lock()
	prev := reqActor
	reqActor = a
	reqMu.Unlock()
	return func() {
		reqMu.Lock()
		reqActor = prev
		reqMu.Unlock()
	}
}

// RequestActor returns actor metadata for the active request scope.
func RequestActor() Actor {
	reqMu.Lock()
	defer reqMu.Unlock()
	return reqActor
}

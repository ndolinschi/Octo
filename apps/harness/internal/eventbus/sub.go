package eventbus

import (
	"log/slog"
	"slices"
	"sync/atomic"
)

// Subscription is a handle to a registered event stream listener.
type Subscription struct {
	bus *Bus
	sub *subscriber
}

// Unsubscribe removes the subscription and stops further deliveries.
func (s Subscription) Unsubscribe() {
	if s.bus == nil || s.sub == nil {
		return
	}
	s.bus.unsubscribe(s.sub)
}

// Dropped returns the number of events dropped for this subscriber because its
// bounded queue was full.
func (s Subscription) Dropped() int64 {
	if s.sub == nil {
		return 0
	}
	return s.sub.dropped.Load()
}

type subscriber struct {
	id       uint64
	ownerID  string
	patterns []string
	ch       chan Envelope
	stop     chan struct{}
	closed   bool
	dropped  atomic.Int64
}

func (b *Bus) deliverLoop(s *subscriber, fn func(Envelope)) {
	defer b.wg.Done()
	for {
		select {
		case <-s.stop:
			return
		case env, ok := <-s.ch:
			if !ok {
				return
			}
			select {
			case <-s.stop:
				return
			default:
			}
			deliverSafe(s.ownerID, env, fn)
		}
	}
}

func deliverSafe(ownerID string, env Envelope, fn func(Envelope)) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("eventbus subscriber panic", "owner", ownerID, "topic", env.Type, "panic", r)
		}
	}()
	fn(env)
}

func filterPatterns(in []string) []string {
	out := make([]string, 0, len(in))
	for _, p := range in {
		if ValidTopicPattern(p) && !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return out
}

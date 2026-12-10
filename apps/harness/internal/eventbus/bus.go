package eventbus

import (
	"crypto/rand"
	"encoding/hex"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// Bus is a thread-safe pub/sub event bus with bounded non-blocking fan-out.
type Bus struct {
	prefix string
	now    func() time.Time

	seq     atomic.Int64
	nextID  atomic.Uint64
	dropped atomic.Int64

	pubMu  sync.Mutex
	mu     sync.RWMutex
	closed bool
	subs   map[uint64]*subscriber
	wg     sync.WaitGroup
}

// New creates an initialized EventBus.
func New() *Bus {
	var raw [6]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return &Bus{prefix: "ev", now: time.Now, subs: make(map[uint64]*subscriber)}
	}
	return &Bus{
		prefix: "ev_" + hex.EncodeToString(raw[:]),
		now:    time.Now,
		subs:   make(map[uint64]*subscriber),
	}
}

// HasSubscribers reports whether at least one active subscriber matches topic.
// Hot paths should check this before allocating event payloads.
func (b *Bus) HasSubscribers(topic string) bool {
	if b == nil || topic == "" {
		return false
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed || len(b.subs) == 0 {
		return false
	}
	for _, s := range b.subs {
		if MatchAny(s.patterns, topic) {
			return true
		}
	}
	return false
}

// Publish stamps Seq, EventID, and Timestamp (when zero) and fans out env
// non-blockingly to matching subscribers.
func (b *Bus) Publish(env Envelope) Envelope {
	if b == nil {
		return env
	}
	b.pubMu.Lock()
	defer b.pubMu.Unlock()

	seq := b.seq.Add(1)
	env.Seq = seq
	if env.EventID == "" {
		env.EventID = b.prefix + "_" + strconv.FormatInt(seq, 10)
	}
	if env.Timestamp.IsZero() {
		env.Timestamp = b.now().UTC()
	}

	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed || len(b.subs) == 0 {
		return env
	}
	for _, s := range b.subs {
		if !MatchAny(s.patterns, env.Type) {
			continue
		}
		select {
		case s.ch <- env:
		default:
			s.dropped.Add(1)
			b.dropped.Add(1)
		}
	}
	return env
}

// Subscribe registers an async callback subscriber for patterns with a bounded
// channel buffer. Panics inside fn are recovered and logged.
func (b *Bus) Subscribe(ownerID string, patterns []string, buffer int, fn func(Envelope)) Subscription {
	if b == nil || fn == nil {
		return Subscription{}
	}
	s := b.addSubscriber(ownerID, patterns, buffer, true)
	if s == nil {
		return Subscription{}
	}
	go b.deliverLoop(s, fn)
	return Subscription{bus: b, sub: s}
}

// SubscribeChan registers a channel-backed subscriber for patterns (ideal for
// SSE stream handlers). The returned channel closes when unsubscribed or when
// the bus closes.
func (b *Bus) SubscribeChan(ownerID string, patterns []string, buffer int) (<-chan Envelope, Subscription) {
	if b == nil {
		ch := make(chan Envelope)
		close(ch)
		return ch, Subscription{}
	}
	s := b.addSubscriber(ownerID, patterns, buffer, false)
	if s == nil {
		ch := make(chan Envelope)
		close(ch)
		return ch, Subscription{}
	}
	return s.ch, Subscription{bus: b, sub: s}
}

func (b *Bus) addSubscriber(ownerID string, patterns []string, buffer int, withLoop bool) *subscriber {
	valid := filterPatterns(patterns)
	if len(valid) == 0 {
		return nil
	}
	if buffer <= 0 {
		buffer = DefaultBuffer
	}
	id := b.nextID.Add(1)
	s := &subscriber{
		id:       id,
		ownerID:  ownerID,
		patterns: valid,
		ch:       make(chan Envelope, buffer),
		stop:     make(chan struct{}),
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.subs[id] = s
	if withLoop {
		b.wg.Add(1)
	}
	b.mu.Unlock()
	return s
}

func (b *Bus) unsubscribe(s *subscriber) {
	b.mu.Lock()
	if cur, ok := b.subs[s.id]; ok && cur == s {
		delete(b.subs, s.id)
		if !s.closed {
			s.closed = true
			close(s.stop)
			close(s.ch)
		}
	}
	b.mu.Unlock()
}

// UnsubscribeOwner removes and closes all subscriptions belonging to ownerID.
func (b *Bus) UnsubscribeOwner(ownerID string) {
	if b == nil || ownerID == "" {
		return
	}
	b.mu.Lock()
	for id, s := range b.subs {
		if s.ownerID == ownerID {
			delete(b.subs, id)
			if !s.closed {
				s.closed = true
				close(s.stop)
				close(s.ch)
			}
		}
	}
	b.mu.Unlock()
}

// SubscriberCount returns the number of active subscriptions.
func (b *Bus) SubscriberCount() int {
	if b == nil {
		return 0
	}
	b.mu.RLock()
	n := len(b.subs)
	b.mu.RUnlock()
	return n
}

// DroppedTotal returns total dropped events across all subscribers.
func (b *Bus) DroppedTotal() int64 {
	if b == nil {
		return 0
	}
	return b.dropped.Load()
}

// Close closes the bus, terminates all subscriptions, and waits for delivery
// goroutines to exit.
func (b *Bus) Close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		b.wg.Wait()
		return
	}
	b.closed = true
	for id, s := range b.subs {
		delete(b.subs, id)
		if !s.closed {
			s.closed = true
			close(s.stop)
			close(s.ch)
		}
	}
	b.mu.Unlock()
	b.wg.Wait()
}

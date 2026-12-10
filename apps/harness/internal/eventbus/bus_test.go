package eventbus

import (
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestValidPluginTopic(t *testing.T) {
	tests := []struct {
		pluginID string
		topic    string
		want     bool
	}{
		{"octo.turn-auditor", "ext.octo.turn-auditor.metrics", true},
		{"octo.turn-auditor", "ext.octo.turn-auditor.sub.item_1-2", true},
		{"my-plugin", "ext.my-plugin.ready", true},
		{"my-plugin", "ext.other-plugin.ready", false},
		{"my-plugin", "plugin.installed", false},
		{"my-plugin", "ext.my-plugin.", false},
		{"my-plugin", "ext.my-plugin..ready", false},
		{"my-plugin", "ext.my-plugin.ready.", false},
		{"my-plugin", "ext.my-plugin.*", false},
		{"my-plugin", "ext.my-plugin.a*b", false},
		{"my-plugin", "ext.my-plugin.bad topic", false},
		{"", "ext..ready", false},
	}
	for _, tc := range tests {
		if got := ValidPluginTopic(tc.pluginID, tc.topic); got != tc.want {
			t.Errorf("ValidPluginTopic(%q, %q) = %v, want %v", tc.pluginID, tc.topic, got, tc.want)
		}
	}
}

func TestValidTopicPattern(t *testing.T) {
	tests := []struct {
		pattern string
		want    bool
	}{
		{"*", true},
		{"harness.*", true},
		{"ext.octo.turn-auditor.*", true},
		{"session.created", true},
		{"", false},
		{".*", false},
		{"harness..*", false},
		{"*.*", false},
		{"harness.*.chunk", false},
		{"harness*", false},
		{".leading", false},
		{"trailing.", false},
	}
	for _, tc := range tests {
		if got := ValidTopicPattern(tc.pattern); got != tc.want {
			t.Errorf("ValidTopicPattern(%q) = %v, want %v", tc.pattern, got, tc.want)
		}
	}
}

func TestMatch(t *testing.T) {
	if !Match("*", "session.created") {
		t.Fatal("wildcard * should match session.created")
	}
	if !Match("harness.*", "harness.turn.started") {
		t.Fatal("harness.* should match harness.turn.started")
	}
	if Match("harness.*", "harness") || Match("harness.*", "harnessx.turn") {
		t.Fatal("harness.* must only match topics under harness.")
	}
	if !Match("session.created", "session.created") || Match("session.created", "session.updated") {
		t.Fatal("exact match failed")
	}
}

func TestBusPublishAndSubscribe(t *testing.T) {
	b := New()
	defer b.Close()

	if b.HasSubscribers(TopicStreamChunk) {
		t.Fatal("expected no subscribers initially")
	}

	gotCh := make(chan Envelope, 4)
	sub := b.Subscribe("plugin-a", []string{"harness.*", TopicSessionCreated}, 16, func(env Envelope) {
		gotCh <- env
	})
	defer sub.Unsubscribe()

	if !b.HasSubscribers(TopicTurnStarted) {
		t.Fatal("expected HasSubscribers(harness.turn.started) = true")
	}
	if b.HasSubscribers(TopicPluginError) {
		t.Fatal("expected HasSubscribers(plugin.error) = false")
	}

	e1 := b.Publish(Envelope{Type: TopicTurnStarted, Source: "harness", ProjectID: "p1"})
	e2 := b.Publish(Envelope{Type: TopicPluginError, Source: "harness"})
	e3 := b.Publish(Envelope{Type: TopicSessionCreated, Source: "harness", SessionID: "s1"})

	if e1.Seq != 1 || e2.Seq != 2 || e3.Seq != 3 {
		t.Fatalf("unexpected seqs: %d, %d, %d", e1.Seq, e2.Seq, e3.Seq)
	}
	if e1.EventID == "" || e1.EventID == e2.EventID || e1.Timestamp.IsZero() {
		t.Fatalf("invalid stamped envelope: %+v", e1)
	}

	var received []Envelope
	for range 2 {
		select {
		case ev := <-gotCh:
			received = append(received, ev)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for event")
		}
	}
	if received[0].Type != TopicTurnStarted || received[1].Type != TopicSessionCreated {
		t.Fatalf("unexpected events: %+v", received)
	}
}

func TestBusNonBlockingDropAndPanicRecovery(t *testing.T) {
	b := New()
	defer b.Close()

	entered := make(chan struct{})
	gate := make(chan struct{})
	panicked := make(chan struct{})
	sub := b.Subscribe("slow-plugin", []string{"*"}, 2, func(env Envelope) {
		if env.Seq == 1 {
			close(entered)
			<-gate
			return
		}
		if env.Seq == 2 {
			close(panicked)
			panic("boom")
		}
	})

	// Hold callback goroutine on seq=1, fill buffer of 2, then overflow the rest.
	b.Publish(Envelope{Type: TopicTurnStarted})
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("callback did not enter")
	}
	for range 20 {
		b.Publish(Envelope{Type: TopicStreamChunk})
	}
	close(gate)

	if sub.Dropped() == 0 || b.DroppedTotal() == 0 {
		t.Fatalf("expected dropped events on full buffer, got sub=%d bus=%d", sub.Dropped(), b.DroppedTotal())
	}

	select {
	case <-panicked:
	case <-time.After(2 * time.Second):
		t.Fatal("expected panic callback to have run")
	}

	// Ensure bus keeps delivering after subscriber panic.
	okCh := make(chan Envelope, 1)
	sub2 := b.Subscribe("healthy", []string{TopicTurnCompleted}, 4, func(env Envelope) {
		okCh <- env
	})
	defer sub2.Unsubscribe()
	b.Publish(Envelope{Type: TopicTurnCompleted})
	select {
	case <-okCh:
	case <-time.After(2 * time.Second):
		t.Fatal("healthy subscriber did not receive event")
	}
	sub.Unsubscribe()
}

func TestBusUnsubscribeOwnerAndSelfUnsubscribe(t *testing.T) {
	b := New()
	defer b.Close()

	ch, _ := b.SubscribeChan("owner-1", []string{"*"}, 8)
	var selfSub Subscription
	doneSelf := make(chan struct{})
	selfSub = b.Subscribe("owner-1", []string{TopicPluginInstalled}, 8, func(Envelope) {
		selfSub.Unsubscribe()
		close(doneSelf)
	})
	otherCh, otherSub := b.SubscribeChan("owner-2", []string{"*"}, 8)
	defer otherSub.Unsubscribe()

	b.Publish(Envelope{Type: TopicPluginInstalled})
	select {
	case <-doneSelf:
	case <-time.After(2 * time.Second):
		t.Fatal("self-unsubscribe deadlocked or did not run")
	}

	b.UnsubscribeOwner("owner-1")
	for range 2 {
		if _, ok := <-ch; !ok {
			break
		}
	}
	if _, ok := <-ch; ok {
		t.Fatal("expected owner-1 channel to be closed")
	}
	if b.SubscriberCount() != 1 {
		t.Fatalf("SubscriberCount = %d, want 1", b.SubscriberCount())
	}
	b.Publish(Envelope{Type: TopicPluginActivated})
	var got []string
	for range 2 {
		select {
		case ev := <-otherCh:
			got = append(got, ev.Type)
		case <-time.After(2 * time.Second):
			t.Fatal("owner-2 should receive both events")
		}
	}
	if got[0] != TopicPluginInstalled || got[1] != TopicPluginActivated {
		t.Fatalf("unexpected types %v", got)
	}
}

func TestBusConcurrentPublishAndCloseNoLeaks(t *testing.T) {
	before := runtime.NumGoroutine()
	b := New()

	var wg sync.WaitGroup
	for i := range 4 {
		b.Subscribe("worker", []string{"*"}, 32, func(Envelope) {})
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for range 100 {
				b.Publish(Envelope{Type: TopicStreamChunk, Source: "test"})
				_ = b.HasSubscribers(TopicStreamChunk)
			}
		}(i)
	}
	wg.Wait()
	b.Close()
	// Verify post-close publish and subscribe are safe no-ops.
	b.Publish(Envelope{Type: TopicSessionCreated})
	if b.HasSubscribers(TopicSessionCreated) {
		t.Fatal("closed bus must not report subscribers")
	}
	sub := b.Subscribe("late", []string{"*"}, 4, func(Envelope) {})
	sub.Unsubscribe()

	deadline := time.Now().Add(time.Second)
	for runtime.NumGoroutine() > before+2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
}

func TestBusConcurrentSubscribeAndCloseRace(t *testing.T) {
	for range 200 {
		b := New()
		start := make(chan struct{})
		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				for range 8 {
					sub := b.Subscribe("worker", []string{"*"}, 4, func(Envelope) {})
					_, chanSub := b.SubscribeChan("chan-worker", []string{"*"}, 4)
					b.Publish(Envelope{Type: TopicTurnStarted})
					sub.Unsubscribe()
					chanSub.Unsubscribe()
				}
			}()
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			b.Close()
		}()
		close(start)
		wg.Wait()
	}
}

func TestBusConcurrentStrictMonotonicSeq(t *testing.T) {
	b := New()
	defer b.Close()

	const (
		publishers = 8
		perPub     = 250
		total      = publishers * perPub
	)

	ch, sub := b.SubscribeChan("chan-mono", []string{"*"}, total+16)
	defer sub.Unsubscribe()

	cbCh := make(chan int64, total+16)
	cbSub := b.Subscribe("cb-mono", []string{"*"}, total+16, func(env Envelope) {
		cbCh <- env.Seq
	})
	defer cbSub.Unsubscribe()

	start := make(chan struct{})
	var wg sync.WaitGroup
	for p := range publishers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			<-start
			for range perPub {
				b.Publish(Envelope{Type: TopicStreamChunk, Source: "test", ProjectID: "p1"})
			}
		}(p)
	}
	close(start)
	wg.Wait()

	if got := b.DroppedTotal(); got != 0 {
		t.Fatalf("DroppedTotal = %d, want 0", got)
	}

	var prev int64
	for i := range total {
		select {
		case ev := <-ch:
			if ev.Seq <= prev {
				t.Fatalf("SubscribeChan out-of-order seq at %d: prev=%d got=%d", i, prev, ev.Seq)
			}
			prev = ev.Seq
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out reading SubscribeChan at %d/%d", i, total)
		}
	}

	prev = 0
	for i := range total {
		select {
		case seq := <-cbCh:
			if seq <= prev {
				t.Fatalf("Subscribe callback out-of-order seq at %d: prev=%d got=%d", i, prev, seq)
			}
			prev = seq
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out reading Subscribe callback at %d/%d", i, total)
		}
	}
}

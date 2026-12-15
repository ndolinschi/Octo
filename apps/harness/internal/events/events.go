package events

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strconv"
	"sync"
	"unicode/utf8"
)

const (
	AgentCreated   = "agent.created"
	AgentUpdated   = "agent.updated"
	MessageCreated = "message.created"
	MessageDelta   = "message.delta"
	// MessageUpdated carries a stored message that changed (a tool call whose input arrived late).
	MessageUpdated = "message.updated"
	ToolStarted    = "tool.started"
	ToolFinished   = "tool.finished"
	NoteChanged    = "note.changed"
	FileChanged    = "file.changed"
	ProjectUpdated = "project.updated"
	TurnFinished   = "turn.finished"
	AgentCompacted = "agent.compacted"
	// ChangeRecorded carries one recorded file change (v7 changes).
	ChangeRecorded = "change.recorded"
	// ProjectAttention says how many approvals and forms wait for the user.
	ProjectAttention = "project.attention"
	// QueueUpdated carries the whole message queue and whether it is paused.
	QueueUpdated = "queue.updated"
	// SecretsChanged carries the names (never values) of secrets that were stored or deleted.
	SecretsChanged = "secrets.changed"
	// AgentActivity says what an agent is doing now (kind, label, tool id).
	AgentActivity = "agent.activity"
	// ThinkingDelta streams an ACP agent's reasoning; it is never stored.
	ThinkingDelta = "message.thinking_delta"
	// AgentPlan carries an ACP agent's whole current plan.
	AgentPlan = "agent.plan"
	// ToolUpdated carries what an ACP tool_call_update changed on a tool row.
	ToolUpdated = "tool.updated"
	SideDelta   = "side.delta"
	SideDone    = "side.done"
	SideError   = "side.error"
	// SideThinking, SideActivity and SideTool are the live activity of a side
	// answer, like thinking.delta, agent.activity and tool.* of a turn.
	SideThinking = "side.thinking"
	SideActivity = "side.activity"
	SideTool     = "side.tool"
	// SettingsChanged carries the ids of settings a PUT /v1/settings changed
	// (never values). It is delivered on every project stream.
	SettingsChanged = "settings.changed"
	// ApprovalRuleCreated carries a rule an "allow always" answer saved;
	// ApprovalRuleDeleted the id of one that was deleted.
	ApprovalRuleCreated = "approval_rule.created"
	ApprovalRuleDeleted = "approval_rule.deleted"
	// PlanCreated carries the plan a plan-mode turn produced; PlanApproved the plan that was approved.
	PlanCreated  = "plan.created"
	PlanApproved = "plan.approved"
	// ConversationRewound says the conversation was cut back to a request.
	ConversationRewound = "conversation.rewound"
	// ConversationCleared says a new conversation started (POST /clear).
	ConversationCleared = "conversation.cleared"
	// SessionCreated, SessionUpdated and SessionCurrent are the project sessions' events: a session appeared, its
	// fields changed (state, title, archive, exchanges), or another main session became current.
	SessionCreated = "session.created"
	SessionUpdated = "session.updated"
	SessionCurrent = "session.current"
	// SessionModeUpdated says a session's active mode, enforcement, or advertised modes changed.
	SessionModeUpdated = "session.mode_updated"
	// SessionDefault says another main session became the project's default (published before SessionCurrent,
	// its old name, which carries the same fields).
	SessionDefault = "session.default"
	// WorkspaceUpdated says a project workspace was created, updated, or removed.
	WorkspaceUpdated = "workspace.updated"
	// SlashCommandsUpdated says the ACP agent's slash commands (or their pending state) changed:
	// refetch GET /slash-commands.
	SlashCommandsUpdated = "slash_commands.updated"
	// MessageSteered says a queued message was injected into the running turn.
	MessageSteered = "message.steered"
	// ContextUpdated says the project's context report changed: refetch GET /context.
	ContextUpdated = "context.updated"
	// ProvidersUpdated says what can run a model changed (a login probe result,
	// a key, a router, the advertised models). Delivered on every project
	// stream; a client refetches GET /v1/providers.
	ProvidersUpdated = "providers.updated"
)

// Sources of a file.changed event.
const (
	SourceUser  = "user"
	SourceAgent = "agent"
)

const (
	subBuffer       = 2048
	maxPooledBufCap = 64 << 10
)

// Event is one serialized BridgeEvent: Data already contains type and seq.
type Event struct {
	Seq  int64
	Type string
	Data []byte
}

// Hub fans events out to per-project subscribers, stamping a per-project seq.
type Hub struct {
	mu       sync.RWMutex
	projects map[string]*stream
}

type stream struct {
	mu     sync.Mutex
	seq    int64
	subs   map[chan Event]struct{}
	closed bool
}

func NewHub() *Hub {
	return &Hub{projects: make(map[string]*stream)}
}

// Publish stamps and delivers an event. fields are merged beside type and seq
// without mutating fields. A subscriber that falls too far behind is closed so
// its client refetches.
func (h *Hub) Publish(projectID, typ string, fields map[string]any) {
	for {
		s := h.stream(projectID)
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			continue
		}
		s.publishLocked(typ, fields)
		s.mu.Unlock()
		return
	}
}

func (s *stream) publishLocked(typ string, fields map[string]any) {
	s.seq++
	if len(s.subs) == 0 {
		return
	}
	data, err := marshalPayload(typ, s.seq, fields)
	if err != nil {
		slog.Error("event marshal", "type", typ, "err", err)
		return
	}
	ev := Event{Seq: s.seq, Type: typ, Data: data}
	for ch := range s.subs {
		select {
		case ch <- ev:
		default:
			delete(s.subs, ch)
			close(ch)
		}
	}
}

// PublishAll delivers an event that belongs to no project (settings.changed) on
// every project stream that exists, each stamped with its own seq. There is no
// global stream: a client watching any project hears it.
func (h *Hub) PublishAll(typ string, fields map[string]any) {
	h.mu.RLock()
	streams := make([]*stream, 0, len(h.projects))
	for _, s := range h.projects {
		streams = append(streams, s)
	}
	h.mu.RUnlock()
	for _, s := range streams {
		s.mu.Lock()
		if !s.closed {
			s.publishLocked(typ, fields)
		}
		s.mu.Unlock()
	}
}

// Subscribe returns a channel of future events and a cancel func. The channel
// is closed when the subscriber is dropped for lagging or cancelled.
func (h *Hub) Subscribe(projectID string) (<-chan Event, func()) {
	for {
		s := h.stream(projectID)
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			continue
		}
		ch := make(chan Event, subBuffer)
		s.subs[ch] = struct{}{}
		s.mu.Unlock()
		cancel := func() {
			s.mu.Lock()
			if _, ok := s.subs[ch]; ok {
				delete(s.subs, ch)
				close(ch)
			}
			s.mu.Unlock()
		}
		return ch, cancel
	}
}

// Forget drops a deleted project's stream, closing its subscribers.
func (h *Hub) Forget(projectID string) {
	h.mu.Lock()
	s, ok := h.projects[projectID]
	if ok {
		delete(h.projects, projectID)
	}
	h.mu.Unlock()
	if !ok {
		return
	}
	s.mu.Lock()
	s.closed = true
	for ch := range s.subs {
		delete(s.subs, ch)
		close(ch)
	}
	s.mu.Unlock()
}

func (h *Hub) stream(id string) *stream {
	h.mu.RLock()
	s := h.projects[id]
	h.mu.RUnlock()
	if s != nil {
		return s
	}
	h.mu.Lock()
	s = h.projects[id]
	if s == nil {
		s = &stream{subs: make(map[chan Event]struct{})}
		h.projects[id] = s
	}
	h.mu.Unlock()
	return s
}

type eventEncoder struct {
	buf bytes.Buffer
	enc *json.Encoder
}

var eventEncoderPool = sync.Pool{
	New: func() any {
		ee := &eventEncoder{}
		ee.enc = json.NewEncoder(&ee.buf)
		return ee
	},
}

func marshalPayload(typ string, seq int64, fields map[string]any) ([]byte, error) {
	ee := eventEncoderPool.Get().(*eventEncoder)
	ee.buf.Reset()
	defer func() {
		if ee.buf.Cap() <= maxPooledBufCap {
			eventEncoderPool.Put(ee)
		}
	}()

	var numBuf [20]byte
	ee.buf.WriteString(`{"type":`)
	if err := writeJSONString(&ee.buf, ee.enc, typ); err != nil {
		return nil, err
	}
	ee.buf.WriteString(`,"seq":`)
	ee.buf.Write(strconv.AppendInt(numBuf[:0], seq, 10))

	for k, v := range fields {
		if k == "type" || k == "seq" {
			continue
		}
		ee.buf.WriteByte(',')
		if err := writeJSONString(&ee.buf, ee.enc, k); err != nil {
			return nil, err
		}
		ee.buf.WriteByte(':')
		switch val := v.(type) {
		case string:
			if err := writeJSONString(&ee.buf, ee.enc, val); err != nil {
				return nil, err
			}
		case int:
			ee.buf.Write(strconv.AppendInt(numBuf[:0], int64(val), 10))
		case int64:
			ee.buf.Write(strconv.AppendInt(numBuf[:0], val, 10))
		case bool:
			if val {
				ee.buf.WriteString("true")
			} else {
				ee.buf.WriteString("false")
			}
		case nil:
			ee.buf.WriteString("null")
		default:
			if err := ee.enc.Encode(val); err != nil {
				return nil, err
			}
			if b := ee.buf.Bytes(); len(b) > 0 && b[len(b)-1] == '\n' {
				ee.buf.Truncate(len(b) - 1)
			}
		}
	}
	ee.buf.WriteByte('}')

	out := make([]byte, ee.buf.Len())
	copy(out, ee.buf.Bytes())
	return out, nil
}

// PublishDelta delivers a MessageDelta event without allocating a map[string]any.
func (h *Hub) PublishDelta(projectID, sessionID, agentID, text string) {
	for {
		s := h.stream(projectID)
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			continue
		}
		s.seq++
		if len(s.subs) > 0 {
			data, err := marshalDelta(s.seq, sessionID, agentID, text)
			if err != nil {
				slog.Error("event marshal", "type", MessageDelta, "err", err)
			} else {
				ev := Event{Seq: s.seq, Type: MessageDelta, Data: data}
				for ch := range s.subs {
					select {
					case ch <- ev:
					default:
						delete(s.subs, ch)
						close(ch)
					}
				}
			}
		}
		s.mu.Unlock()
		return
	}
}

func marshalDelta(seq int64, sessionID, agentID, text string) ([]byte, error) {
	ee := eventEncoderPool.Get().(*eventEncoder)
	defer func() {
		if ee.buf.Cap() <= maxPooledBufCap {
			eventEncoderPool.Put(ee)
		}
	}()
	ee.buf.Reset()
	ee.buf.WriteString(`{"type":"message.delta","seq":`)
	var numBuf [24]byte
	ee.buf.Write(strconv.AppendInt(numBuf[:0], seq, 10))
	ee.buf.WriteString(`,"agent_id":`)
	if err := writeJSONString(&ee.buf, ee.enc, agentID); err != nil {
		return nil, err
	}
	if sessionID != "" {
		ee.buf.WriteString(`,"session_id":`)
		if err := writeJSONString(&ee.buf, ee.enc, sessionID); err != nil {
			return nil, err
		}
	}
	ee.buf.WriteString(`,"text":`)
	if err := writeJSONString(&ee.buf, ee.enc, text); err != nil {
		return nil, err
	}
	ee.buf.WriteByte('}')
	out := make([]byte, ee.buf.Len())
	copy(out, ee.buf.Bytes())
	return out, nil
}

func writeJSONString(buf *bytes.Buffer, enc *json.Encoder, s string) error {
	origLen := buf.Len()
	buf.WriteByte('"')
	start := 0
	for i := 0; i < len(s); {
		c := s[i]
		if c >= 0x20 && c < 0x80 && c != '"' && c != '\\' && c != '<' && c != '>' && c != '&' {
			i++
			continue
		}
		if c >= 0x80 {
			r, size := utf8.DecodeRuneInString(s[i:])
			if r != utf8.RuneError && r != '\u2028' && r != '\u2029' {
				i += size
				continue
			}
		}
		switch c {
		case '"', '\\':
			if i > start {
				buf.WriteString(s[start:i])
			}
			buf.WriteByte('\\')
			buf.WriteByte(c)
			i++
			start = i
		case '\n':
			if i > start {
				buf.WriteString(s[start:i])
			}
			buf.WriteString(`\n`)
			i++
			start = i
		case '\r':
			if i > start {
				buf.WriteString(s[start:i])
			}
			buf.WriteString(`\r`)
			i++
			start = i
		case '\t':
			if i > start {
				buf.WriteString(s[start:i])
			}
			buf.WriteString(`\t`)
			i++
			start = i
		default:
			buf.Truncate(origLen)
			if err := enc.Encode(s); err != nil {
				return err
			}
			if b := buf.Bytes(); len(b) > 0 && b[len(b)-1] == '\n' {
				buf.Truncate(len(b) - 1)
			}
			return nil
		}
	}
	if start < len(s) {
		buf.WriteString(s[start:])
	}
	buf.WriteByte('"')
	return nil
}

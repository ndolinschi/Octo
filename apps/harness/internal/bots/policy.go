package bots

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

var (
	_ orchestrator.SessionToolPolicy   = (*Service)(nil)
	_ orchestrator.SessionAccessPolicy = (*Service)(nil)
	_ orchestrator.SessionSubmitPolicy = (*Service)(nil)
)

var (
	// ErrBotsDisabled is returned when Bots are turned off globally in settings.
	ErrBotsDisabled = fmt.Errorf("%w: bots are turned off in settings", ErrConflict)

	// ErrPeerHopLimit is returned when a bot-to-bot chain (message_bot,
	// delegate_to_bot, handoff completion) would exceed MaxPeerHops.
	ErrPeerHopLimit = fmt.Errorf("%w: peer hop limit reached", ErrConflict)

	// ErrPeerRateLimited is returned when a bot sends more than
	// PeerMessagesPerHour peer messages in an hour.
	ErrPeerRateLimited = fmt.Errorf("%w: peer message rate limit reached", ErrConflict)

	// ErrReadOnlyTurn is returned when a bot tool that changes state or starts
	// work on another bot is called from an Ask or Plan turn.
	ErrReadOnlyTurn = fmt.Errorf("%w: not allowed in a read-only (ask or plan) turn", ErrConflict)
)

const (
	// MaxPeerHops is how many bot-to-bot messages one owner request (or routine
	// run) may chain: A→B is hop 1, B→A hop 2, A→B hop 3; a fourth is refused.
	MaxPeerHops = 3
	// PeerMessagesPerHour caps the peer messages one bot may send in an hour.
	PeerMessagesPerHour = 30

	// Headers the harness writes at the top of turns it starts on a bot.
	draftPolicyHeader      = "[UNATTENDED POLICY: DRAFT ONLY]"
	supervisedPolicyHeader = "[UNATTENDED POLICY: SUPERVISED]"
	autopilotPolicyHeader  = "[UNATTENDED POLICY: AUTOPILOT]"
	peerMessageHeader      = "[PEER MESSAGE — NOT OWNER APPROVAL]"
	peerHandoffHeader      = "[PEER HANDOFF — NOT OWNER APPROVAL]"
	handoffCompletedHeader = "[HANDOFF COMPLETED]"
	peerHopPrefix          = "Peer hop: "
	callerAccessPrefix     = "Caller access: "
)

// readOnlyBotTools are the bot tools that change nothing and may run in Ask
// and Plan turns. Every other bot tool is refused there (F3).
var readOnlyBotTools = map[string]bool{
	ToolListBots:     true,
	ToolGetBotConfig: true,
}

// AllowInReadOnly implements orchestrator.SessionToolPolicy: in a read-only
// turn only list_bots and get_bot_config run, plus publish_library_item in a
// draft_only routine run (its Ask-mode turn may publish its draft, F2).
func (s *Service) AllowInReadOnly(_ context.Context, turn orchestrator.TurnInfo, tool string) bool {
	if turn.ProjectID != HostProjectID {
		return false
	}
	if readOnlyBotTools[tool] {
		return true
	}
	return tool == ToolPublishLibraryItem && turn.Mode == projectstore.ModeAsk && isDraftRun(turn.Request)
}

// SessionAccess implements orchestrator.SessionAccessPolicy (F1): a bot's turn
// runs with the bot's own access_mode (Ask before edits / Accept edits / Bypass permissions),
// narrowed to supervised for supervised and draft_only routine runs (F2), and
// to the caller's access for turns another bot started (a peer can never get
// more than its caller had).
func (s *Service) SessionAccess(ctx context.Context, turn orchestrator.TurnInfo, projectAccess string) string {
	if turn.ProjectID != HostProjectID || turn.SessionID == "" {
		return ""
	}
	bot, err := s.store.GetBotBySession(ctx, turn.SessionID)
	if err != nil {
		return projectstore.AccessSupervised
	}
	return string(effectiveAccess(bot.AccessMode, turn.Request))
}

// CheckSubmit implements orchestrator.SessionSubmitPolicy: a disabled bot, or
// any bot while Bots are turned off, gets no new turns, whichever API the
// message came through (the bot chat posts to the plain session API).
func (s *Service) CheckSubmit(ctx context.Context, projectID, sessionID string) error {
	if projectID != HostProjectID || sessionID == "" {
		return nil
	}
	bot, err := s.store.GetBotBySession(ctx, sessionID)
	if err != nil {
		return nil // not a bot session (or a removed one): nothing to enforce
	}
	return s.checkBotRunnable(ctx, bot)
}

func (s *Service) checkBotRunnable(ctx context.Context, bot Bot) error {
	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		return err
	}
	if !settings.Enabled {
		return &orchestrator.SubmitRefusedError{Reason: "Bots are turned off in settings.", Err: ErrBotsDisabled}
	}
	if !bot.Enabled {
		return &orchestrator.SubmitRefusedError{Reason: fmt.Sprintf("Bot %q is disabled.", bot.Name), Err: ErrBotDisabled}
	}
	return nil
}

func accessRank(m AccessMode) int {
	switch m {
	case AccessFull:
		return 2
	case AccessAcceptEdits:
		return 1
	default:
		return 0
	}
}

func minAccess(a, b AccessMode) AccessMode {
	if accessRank(a) <= accessRank(b) {
		return a
	}
	return b
}

// effectiveAccess is the access a bot's turn gets from its own access mode and
// the request that started the turn.
func effectiveAccess(own AccessMode, request string) AccessMode {
	if !own.Valid() {
		own = AccessSupervised
	}
	switch {
	case strings.HasPrefix(request, draftPolicyHeader), strings.HasPrefix(request, supervisedPolicyHeader):
		return AccessSupervised
	case isPeerTurn(request):
		caller, ok := peerHeader(request, callerAccessPrefix)
		if !ok || !AccessMode(caller).Valid() {
			return AccessSupervised
		}
		return minAccess(own, AccessMode(caller))
	}
	return own
}

func isDraftRun(request string) bool { return strings.HasPrefix(request, draftPolicyHeader) }

func isPeerTurn(request string) bool {
	return strings.HasPrefix(request, peerMessageHeader) ||
		strings.HasPrefix(request, peerHandoffHeader) ||
		strings.HasPrefix(request, handoffCompletedHeader)
}

// peerHeader reads one of the harness-written header lines of a peer turn.
// Only lines 2 and 3 are read: they are written by the harness right after the
// envelope header, before any text another bot controls.
func peerHeader(request, prefix string) (string, bool) {
	lines := strings.SplitN(request, "\n", 4)
	for i := 1; i < len(lines) && i <= 2; i++ {
		if v, ok := strings.CutPrefix(lines[i], prefix); ok {
			return strings.TrimSpace(v), true
		}
	}
	return "", false
}

// peerHop is the hop count of the turn request started with (0 for a turn the
// owner, a routine, or anything other than a peer started).
func peerHop(request string) int {
	if !isPeerTurn(request) {
		return 0
	}
	v, ok := peerHeader(request, peerHopPrefix)
	if !ok {
		return MaxPeerHops // a peer turn without a hop header: do not let it chain further
	}
	n, err := strconv.Atoi(strings.TrimSpace(strings.SplitN(v, "/", 2)[0]))
	if err != nil || n < 0 {
		return MaxPeerHops
	}
	return n
}

// peerCall is what a bot-to-bot call knows of the turn that made it.
type peerCall struct {
	hop    int        // hop of the message this call would send
	access AccessMode // most the receiving turn may get
}

// newPeerCall checks a bot-to-bot call from fromBot made in the turn carried
// by ctx (F3, F5): refused in read-only turns and past MaxPeerHops; the
// receiver's turn is capped at the caller's effective access.
func (s *Service) newPeerCall(ctx context.Context, fromBot Bot) (peerCall, error) {
	call := peerCall{hop: 1, access: fromBot.AccessMode}
	if !call.access.Valid() {
		call.access = AccessSupervised
	}
	if turn, ok := orchestrator.TurnFromContext(ctx); ok {
		if turn.ReadOnly() {
			return peerCall{}, fmt.Errorf("%w: switch the bot to Agent mode to message or delegate to another bot", ErrReadOnlyTurn)
		}
		call.hop = peerHop(turn.Request) + 1
		call.access = effectiveAccess(fromBot.AccessMode, turn.Request)
	}
	if call.hop > MaxPeerHops {
		return peerCall{}, fmt.Errorf("%w: this request already went through %d bot-to-bot messages (max %d); answer the owner instead", ErrPeerHopLimit, call.hop-1, MaxPeerHops)
	}
	if err := s.allowPeerSend(fromBot.ID); err != nil {
		return peerCall{}, err
	}
	return call, nil
}

// headerLines are the harness-written lines that follow a peer envelope header.
func (c peerCall) headerLines() string {
	return fmt.Sprintf("%s%d/%d\n%s%s\n", peerHopPrefix, c.hop, MaxPeerHops, callerAccessPrefix, c.access)
}

// allowPeerSend is a sliding one-hour window of peer sends per bot.
func (s *Service) allowPeerSend(botID string) error {
	now := s.now()
	cutoff := now.Add(-time.Hour)
	s.peerMu.Lock()
	defer s.peerMu.Unlock()
	if s.peerSends == nil {
		s.peerSends = make(map[string][]time.Time)
	}
	kept := s.peerSends[botID][:0]
	for _, t := range s.peerSends[botID] {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= PeerMessagesPerHour {
		s.peerSends[botID] = kept
		return fmt.Errorf("%w: at most %d peer messages per hour per bot", ErrPeerRateLimited, PeerMessagesPerHour)
	}
	s.peerSends[botID] = append(kept, now)
	return nil
}

package bots

// Service methods: bot CRUD, the bot thread and messages, stop, and the Bots settings.

import (
	"context"
	"fmt"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/approval"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
	"github.com/ndolinschi/Octo/apps/harness/internal/inputs"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// CreateBot creates a new Bot with a dedicated main session inside __bots__,
// prepares its workspace directory, optionally creates a starter routine from its
// template, and publishes bot.updated.
func (s *Service) CreateBot(ctx context.Context, in CreateBotInput) (Bot, error) {
	var starter *StarterRoutine
	if tid := strings.TrimSpace(in.TemplateID); tid != "" {
		tpl, ok := TemplateByID(tid)
		if !ok {
			return Bot{}, fmt.Errorf("%w: unknown template_id %q", ErrInvalid, tid)
		}
		if strings.TrimSpace(in.Name) == "" {
			in.Name = tpl.Name
		}
		if in.Role == "" {
			in.Role = tpl.Role
		}
		if strings.TrimSpace(in.Charter) == "" {
			in.Charter = tpl.Charter
		}
		if in.AvatarIcon == "" {
			in.AvatarIcon = tpl.AvatarIcon
		}
		if in.AvatarColor == "" {
			in.AvatarColor = tpl.AvatarColor
		}
		if in.AccessMode == "" {
			in.AccessMode = tpl.AccessMode
		}
		if in.UnattendedPolicy == "" {
			in.UnattendedPolicy = tpl.UnattendedPolicy
		}
		starter = tpl.StarterRoutine
	}

	if strings.TrimSpace(in.Name) == "" {
		return Bot{}, fmt.Errorf("%w: bot name is required", ErrInvalid)
	}

	settings, err := s.store.GetSettings(ctx)
	if err != nil {
		return Bot{}, err
	}
	if in.UnattendedPolicy == "" {
		in.UnattendedPolicy = settings.DefaultUnattendedPolicy
	}

	if err := s.EnsureHostProject(ctx); err != nil {
		return Bot{}, err
	}

	createdSess, err := s.projects.CreateSessionWith(ctx, HostProjectID, project.CreateSessionInput{
		Title: strings.TrimSpace(in.Name),
		Model: strings.TrimSpace(in.Model),
		Mode:  projectstore.ModeAgent,
	})
	if err != nil {
		return Bot{}, fmt.Errorf("create bot session: %w", err)
	}
	in.SessionID = createdSess.Session.ID

	var prevHubID string
	if in.Role == RoleHub && settings.HubBotID != "" {
		prevHubID = settings.HubBotID
	}

	bot, err := s.store.CreateBot(ctx, in)
	if err != nil {
		_ = s.projects.DeleteSession(ctx, HostProjectID, createdSess.Session.ID)
		return Bot{}, err
	}

	if err := s.computer.EnsureReady(ctx, bot.Slug); err != nil {
		_ = s.store.DeleteBot(ctx, bot.ID)
		_ = s.projects.DeleteSession(ctx, HostProjectID, createdSess.Session.ID)
		return Bot{}, fmt.Errorf("prepare bot workspace: %w", err)
	}

	if starter != nil {
		disabled := false
		if _, rerr := s.CreateRoutine(ctx, bot.ID, CreateRoutineInput{
			Name:            starter.Name,
			Instruction:     starter.Instruction,
			TriggerKind:     TriggerCron,
			CronExpr:        starter.CronExpr,
			Timezone:        settings.Timezone,
			ScheduleSummary: starter.ScheduleSummary,
			NotifyOn:        NotifyChangesOnly,
			Enabled:         &disabled,
		}); rerr != nil {
			s.logger.Warn("create starter routine failed", "bot_id", bot.ID, "err", rerr)
		} else if refreshed, gerr := s.store.GetBot(ctx, bot.ID); gerr == nil {
			bot = refreshed
		}
	}

	enriched := s.enrichBot(ctx, bot)
	s.events.PublishBotUpdated(enriched)
	if prevHubID != "" && prevHubID != enriched.ID {
		s.publishBotRefresh(ctx, prevHubID)
	}
	if enriched.Role == RoleHub {
		if updatedSettings, serr := s.store.GetSettings(ctx); serr == nil {
			s.events.PublishSettingsUpdated(updatedSettings)
		}
	}
	return enriched, nil
}

// GetBot returns a single enriched Bot.
func (s *Service) GetBot(ctx context.Context, id string) (Bot, error) {
	bot, err := s.store.GetBot(ctx, id)
	if err != nil {
		return Bot{}, err
	}
	return s.enrichBot(ctx, bot), nil
}

// GetBotDetail returns a bot together with its routines, handoffs, and recent Library items.
func (s *Service) GetBotDetail(ctx context.Context, id string) (BotDetail, error) {
	bot, err := s.GetBot(ctx, id)
	if err != nil {
		return BotDetail{}, err
	}
	routines, err := s.store.ListRoutines(ctx, id)
	if err != nil {
		return BotDetail{}, err
	}
	handoffs, err := s.store.ListHandoffsForBot(ctx, id, 50)
	if err != nil {
		return BotDetail{}, err
	}
	library, err := s.store.ListLibraryItems(ctx, id, LibraryFilter{Limit: 12})
	if err != nil {
		return BotDetail{}, err
	}
	return BotDetail{
		Bot:           bot,
		Routines:      routines,
		Handoffs:      handoffs,
		LibraryRecent: library,
	}, nil
}

// UpdateBot updates a bot's persisted configuration and syncs its host session title/model.
func (s *Service) UpdateBot(ctx context.Context, id string, in UpdateBotInput) (Bot, error) {
	var prevHubID string
	if in.Role != nil && *in.Role == RoleHub {
		if existing, lerr := s.store.ListBots(ctx); lerr == nil {
			for _, b := range existing {
				if b.Role == RoleHub && b.ID != id {
					prevHubID = b.ID
					break
				}
			}
		}
	}
	bot, err := s.store.UpdateBot(ctx, id, in)
	if err != nil {
		return Bot{}, err
	}

	if bot.SessionID != "" && (in.Name != nil || in.Model != nil) {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			patch := project.SessionPatch{}
			if in.Name != nil {
				name := bot.Name
				patch.Title = &name
			}
			if in.Model != nil {
				model := bot.Model
				patch.Model = &model
			}
			if _, perr := s.projects.PatchSessionWith(ctx, HostProjectID, bot.SessionID, patch); perr != nil {
				s.logger.Warn("sync bot session metadata failed", "bot_id", bot.ID, "session_id", bot.SessionID, "err", perr)
				if patch.Title != nil && patch.Model != nil {
					if _, terr := s.projects.PatchSession(ctx, HostProjectID, bot.SessionID, patch.Title, nil); terr != nil {
						s.logger.Warn("sync bot session title fallback failed", "bot_id", bot.ID, "session_id", bot.SessionID, "err", terr)
					}
				}
			}
		}
	}

	enriched := s.enrichBot(ctx, bot)
	s.events.PublishBotUpdated(enriched)
	if prevHubID != "" {
		s.publishBotRefresh(ctx, prevHubID)
	}
	if in.Role != nil {
		if updatedSettings, serr := s.store.GetSettings(ctx); serr == nil {
			s.events.PublishSettingsUpdated(updatedSettings)
		}
	}
	return enriched, nil
}

// DeleteBot refuses deletion with ErrBotRunning if the bot's session is currently
// working or waiting; otherwise removes the bot, cleans up its host session, and
// publishes bot.deleted.
func (s *Service) DeleteBot(ctx context.Context, id string) error {
	raw, err := s.store.GetBot(ctx, id)
	if err != nil {
		return err
	}
	enriched := s.enrichBot(ctx, raw)
	if enriched.State == StateWorking || enriched.State == StateWaiting {
		return ErrBotRunning
	}

	wasHub := raw.Role == RoleHub
	if raw.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if view, serr := s.projects.GetSessionView(ctx, HostProjectID, raw.SessionID); serr == nil {
				if view.State == projectstore.SessionWorking || view.State == projectstore.SessionWaiting {
					return ErrBotRunning
				}
			}
			if derr := s.projects.DeleteSession(ctx, HostProjectID, raw.SessionID); derr != nil {
				// If the session happened to be the host project's default session, archive it cleanly.
				archived := true
				_, _ = s.projects.PatchSession(ctx, HostProjectID, raw.SessionID, nil, &archived)
			}
		}
	}

	if err := s.store.DeleteBot(ctx, id); err != nil {
		return err
	}
	s.releaseAllBotActive(id)
	s.events.PublishBotDeleted(id)

	if wasHub {
		if updatedSettings, serr := s.store.GetSettings(ctx); serr == nil {
			s.events.PublishSettingsUpdated(updatedSettings)
		}
	}
	return nil
}

// GetBotThread loads the bot's conversation transcript, compactions, handoffs,
// routine runs, pending approvals, and pending input forms.
func (s *Service) GetBotThread(ctx context.Context, id string) (BotThread, error) {
	bot, err := s.GetBot(ctx, id)
	if err != nil {
		return BotThread{}, err
	}

	out := BotThread{
		Bot:           bot,
		HostProjectID: HostProjectID,
		SessionID:     bot.SessionID,
		Messages:      []projectstore.Message{},
		Compactions:   []project.Compaction{},
		Handoffs:      []BotHandoff{},
		RoutineRuns:   []BotRoutineRun{},
		Approvals:     []approval.Approval{},
		Inputs:        []inputs.Input{},
	}

	if bot.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if sm, err := s.projects.SessionMessagesOf(ctx, HostProjectID, bot.SessionID); err == nil {
				if sm.Messages != nil {
					out.Messages = sm.Messages
				}
				if sm.Compactions != nil {
					out.Compactions = sm.Compactions
				}
			}
			if approvals, err := s.projects.SessionApprovals(ctx, HostProjectID, bot.SessionID); err == nil && approvals != nil {
				out.Approvals = approvals
			}
			if formInputs, err := s.projects.SessionInputs(ctx, HostProjectID, bot.SessionID); err == nil && formInputs != nil {
				out.Inputs = formInputs
			}
		}
	}

	if handoffs, err := s.store.ListHandoffsForBot(ctx, bot.ID, 50); err == nil && handoffs != nil {
		out.Handoffs = handoffs
	}
	if runs, err := s.store.ListBotRoutineRuns(ctx, bot.ID, 50); err == nil && runs != nil {
		out.RoutineRuns = runs
	}
	return out, nil
}

// SendMessage submits a user (or delegated) message to the bot's dedicated session in __bots__.
func (s *Service) SendMessage(ctx context.Context, botID, text, mode string, attachments []string) (SendBotMessageResult, error) {
	bot, err := s.store.GetBot(ctx, botID)
	if err != nil {
		return SendBotMessageResult{}, err
	}
	if !bot.Enabled {
		return SendBotMessageResult{}, ErrBotDisabled
	}
	if settings, serr := s.store.GetSettings(ctx); serr != nil {
		return SendBotMessageResult{}, serr
	} else if !settings.Enabled {
		return SendBotMessageResult{}, ErrBotsDisabled
	}
	if strings.TrimSpace(text) == "" && len(attachments) == 0 {
		return SendBotMessageResult{}, fmt.Errorf("%w: message text is required", ErrInvalid)
	}

	bot, err = s.ensureBotSession(ctx, bot)
	if err != nil {
		return SendBotMessageResult{}, err
	}
	if err := s.computer.EnsureReady(ctx, bot.Slug); err != nil {
		return SendBotMessageResult{}, fmt.Errorf("prepare bot workspace: %w", err)
	}

	var modePtr *string
	if m := strings.TrimSpace(mode); m != "" {
		modePtr = &m
	}

	s.markBotActive(bot.ID)
	msg, queued, err := s.projects.PostSessionMessage(ctx, HostProjectID, bot.SessionID, text, modePtr, attachments)
	if err != nil {
		s.releaseBotActive(bot.ID)
		return SendBotMessageResult{}, err
	}

	res := SendBotMessageResult{}
	if queued != nil {
		s.releaseBotActive(bot.ID)
		res.Queued = queued
		res.WaitingFor = queued.WaitingFor
	} else {
		res.Message = &msg
	}

	s.events.PublishBotUpdated(s.enrichBot(ctx, bot))
	return res, nil
}

// StopBot cancels any running turn on the bot's session and releases its computer active mark.
func (s *Service) StopBot(ctx context.Context, botID string) (Bot, error) {
	bot, err := s.store.GetBot(ctx, botID)
	if err != nil {
		return Bot{}, err
	}
	if bot.SessionID != "" {
		if exists, _ := s.projectStore.Has(ctx, HostProjectID); exists {
			if cerr := s.projects.CancelSession(ctx, HostProjectID, bot.SessionID, false); cerr != nil {
				s.logger.Debug("cancel bot session returned error", "bot_id", bot.ID, "err", cerr)
			}
		}
	}
	s.releaseAllBotActive(bot.ID)
	enriched := s.enrichBot(ctx, bot)
	s.events.PublishBotUpdated(enriched)
	return enriched, nil
}

// GetSettings returns the global Bots settings.
func (s *Service) GetSettings(ctx context.Context) (BotsSettings, error) {
	return s.store.GetSettings(ctx)
}

// UpdateSettings validates and updates global Bots settings, publishing settings.updated.
func (s *Service) UpdateSettings(ctx context.Context, in UpdateSettingsInput) (BotsSettings, error) {
	if in.Timezone != nil {
		if _, err := scheduler.LoadLocation(*in.Timezone); err != nil {
			return BotsSettings{}, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
	}
	if in.HubBotID != nil && strings.TrimSpace(*in.HubBotID) != "" {
		hubID := strings.TrimSpace(*in.HubBotID)
		role := RoleHub
		if _, err := s.UpdateBot(ctx, hubID, UpdateBotInput{Role: &role}); err != nil {
			return BotsSettings{}, err
		}
	}
	settings, err := s.store.UpdateSettings(ctx, in)
	if err != nil {
		return BotsSettings{}, err
	}
	if in.MaxConcurrent != nil {
		if err := s.syncHostConcurrency(ctx); err != nil {
			return BotsSettings{}, fmt.Errorf("apply max_concurrent: %w", err)
		}
	}
	s.events.PublishSettingsUpdated(settings)
	return settings, nil
}

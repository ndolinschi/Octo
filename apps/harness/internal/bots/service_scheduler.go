package bots

// Service methods: the scheduler store adapter, the routine executor and the routine prompt.

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/bots/scheduler"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

type schedulerStoreAdapter struct {
	svc *Service
}

func (a *schedulerStoreAdapter) RecoverInterruptedRuns(ctx context.Context) error {
	_, err := a.svc.store.RecoverInterruptedRuns(ctx)
	return err
}

func (a *schedulerStoreAdapter) GetLimits(ctx context.Context) (scheduler.Limits, error) {
	st, err := a.svc.store.GetSettings(ctx)
	if err != nil {
		return scheduler.Limits{}, err
	}
	return scheduler.Limits{
		PerRoutineHourly: st.PerRoutineHourlyLimit,
		GlobalHourly:     st.HourlyRoutineLimit,
	}, nil
}

func (a *schedulerStoreAdapter) ListEnabledRoutines(ctx context.Context, kind scheduler.TriggerKind) ([]scheduler.RoutineRecord, error) {
	if !a.botsEnabled(ctx) {
		return nil, nil // Bots turned off: no routine fires (F6)
	}
	all, err := a.svc.store.ListAllEnabledRoutines(ctx)
	if err != nil {
		return nil, err
	}
	want := RoutineTriggerKind(kind)
	out := make([]scheduler.RoutineRecord, 0, len(all))
	for _, r := range all {
		if want != "" && r.TriggerKind != want {
			continue
		}
		out = append(out, toSchedulerRoutine(r))
	}
	return out, nil
}

func (a *schedulerStoreAdapter) GetRoutine(ctx context.Context, routineID string) (scheduler.RoutineRecord, error) {
	r, err := a.svc.store.GetRoutine(ctx, routineID)
	if err != nil {
		return scheduler.RoutineRecord{}, err
	}
	rec := toSchedulerRoutine(r)
	if !a.botsEnabled(ctx) {
		rec.Enabled = false // webhooks of a turned-off Bots answer "routine disabled"
	}
	return rec, nil
}

func (a *schedulerStoreAdapter) botsEnabled(ctx context.Context) bool {
	st, err := a.svc.store.GetSettings(ctx)
	return err == nil && st.Enabled
}

func (a *schedulerStoreAdapter) CountRunsSince(ctx context.Context, routineID string, since time.Time) (int, error) {
	return a.svc.store.CountRunsSince(ctx, since, routineID)
}

func (a *schedulerStoreAdapter) CreateRun(ctx context.Context, run scheduler.RunRecord) (scheduler.RunRecord, error) {
	in := BotRoutineRun{
		ID:             run.ID,
		RoutineID:      run.RoutineID,
		BotID:          run.BotID,
		TriggerSource:  fromSchedulerTriggerSource(run.TriggerSource),
		Status:         fromSchedulerRunStatus(run.Status),
		PayloadPreview: truncateText(run.Payload, 500),
		Summary:        run.Summary,
		Error:          run.ErrorMessage,
		StartedAt:      Stamp(run.StartedAt),
	}
	if run.FinishedAt != nil {
		in.FinishedAt = Stamp(*run.FinishedAt)
	}
	stored, err := a.svc.store.RecordRoutineRun(ctx, in)
	if err != nil {
		return scheduler.RunRecord{}, err
	}
	a.svc.events.PublishRoutineRun(stored)
	run.ID = stored.ID
	return run, nil
}

func (a *schedulerStoreAdapter) UpdateRun(ctx context.Context, run scheduler.RunRecord) error {
	status := fromSchedulerRunStatus(run.Status)
	patch := UpdateRoutineRunInput{
		Status:  &status,
		Summary: &run.Summary,
		Error:   &run.ErrorMessage,
	}
	if run.FinishedAt != nil {
		fin := Stamp(*run.FinishedAt)
		patch.FinishedAt = &fin
	}
	updated, err := a.svc.store.UpdateRoutineRun(ctx, run.ID, patch)
	if err != nil {
		return err
	}
	a.svc.events.PublishRoutineRun(updated)
	return nil
}

func (a *schedulerStoreAdapter) UpdateRoutineSchedule(ctx context.Context, routineID string, lastRunAt, nextRunAt *time.Time, lastStatus scheduler.RunStatus) error {
	patch := UpdateRoutineInput{}
	if lastRunAt != nil {
		s := Stamp(*lastRunAt)
		patch.LastRunAt = &s
	}
	if nextRunAt != nil {
		s := Stamp(*nextRunAt)
		patch.NextRunAt = &s
	}
	if lastStatus != "" {
		st := fromSchedulerRunStatus(lastStatus)
		patch.LastStatus = &st
	}
	updated, err := a.svc.store.UpdateRoutine(ctx, routineID, patch)
	if err != nil {
		return err
	}
	a.svc.events.PublishRoutineUpdated(updated)
	return nil
}

type schedulerExecutor struct {
	svc *Service
}

func (e *schedulerExecutor) ExecuteRoutine(ctx context.Context, routine scheduler.RoutineRecord, run scheduler.RunRecord, wrappedPayload string) (scheduler.ExecutionResult, error) {
	bot, err := e.svc.store.GetBot(ctx, routine.BotID)
	if err != nil {
		return scheduler.ExecutionResult{}, err
	}
	if !bot.Enabled {
		return scheduler.ExecutionResult{}, ErrBotDisabled
	}

	settings, err := e.svc.store.GetSettings(ctx)
	if err != nil {
		return scheduler.ExecutionResult{}, err
	}
	if !settings.Enabled {
		return scheduler.ExecutionResult{}, ErrBotsDisabled
	}
	policy := bot.UnattendedPolicy
	if !policy.Valid() {
		policy = settings.DefaultUnattendedPolicy
	}
	if !policy.Valid() {
		policy = UnattendedDraftOnly
	}

	var skillText string
	if routine.SkillID != "" {
		if sk, err := e.svc.store.GetSkill(ctx, routine.SkillID); err == nil {
			skillText = fmt.Sprintf("Skill playbook (%s): %s\n%s", sk.Name, sk.Description, strings.TrimSpace(sk.InstructionsMD))
			if sk.RequiresApproval && policy == UnattendedAutopilot {
				policy = UnattendedSupervised // a skill that requires approval never runs on autopilot
			}
		}
	}

	prompt, mode := buildRoutinePrompt(routine, run, policy, skillText, wrappedPayload)

	res, err := e.svc.SendMessage(ctx, bot.ID, prompt, mode, nil)
	if err != nil {
		return scheduler.ExecutionResult{}, err
	}

	if res.Message != nil && res.Message.ID > 0 {
		msgID := res.Message.ID
		if updatedRun, uerr := e.svc.store.UpdateRoutineRun(ctx, run.ID, UpdateRoutineRunInput{
			TurnMessageID: &msgID,
		}); uerr == nil {
			e.svc.events.PublishRoutineRun(updatedRun)
		}
		return scheduler.ExecutionResult{
			Summary: fmt.Sprintf("Dispatched routine %q turn (message #%d) on %s", routine.Name, msgID, bot.Name),
		}, nil
	}
	return scheduler.ExecutionResult{
		Summary: fmt.Sprintf("Queued routine %q turn on %s", routine.Name, bot.Name),
	}, nil
}

func buildRoutinePrompt(routine scheduler.RoutineRecord, run scheduler.RunRecord, policy UnattendedPolicy, skillText, wrappedPayload string) (prompt string, mode string) {
	var b strings.Builder
	switch policy {
	case UnattendedDraftOnly:
		// Draft only runs read-only (Ask mode, enforced in the tool gate): no file writes, no writing
		// commands, no delegation; the draft is the reply, memory under the bot's folder, or a Library item.
		mode = projectstore.ModeAsk
		b.WriteString(draftPolicyHeader + "\n")
		b.WriteString("You are running an unattended routine under DRAFT ONLY policy, in read-only mode: you cannot write files, run commands that change anything, or message or delegate to other bots. ")
		b.WriteString("Investigate with read-only tools and write your draft as your reply; you may publish it with publish_library_item.\n\n")
	case UnattendedSupervised:
		// Supervised runs in Agent mode with approvals forced on (Ask before edits), whatever the bot's access mode.
		mode = projectstore.ModeAgent
		b.WriteString(supervisedPolicyHeader + "\n")
		b.WriteString("You are running an unattended routine under SUPERVISED policy. Every write and command waits for the owner's approval card.\n\n")
	case UnattendedAutopilot:
		mode = projectstore.ModeAutopilot
		b.WriteString(autopilotPolicyHeader + "\n")
		b.WriteString("You are running an unattended routine under AUTOPILOT policy. Carry out the routine instruction thoroughly and publish any outputs to your Library.\n\n")
	default:
		mode = projectstore.ModeAgent
	}

	fmt.Fprintf(&b, "[Routine Run: %s (routine_id=%s, run_id=%s, trigger=%s)]\n",
		routine.Name, routine.ID, run.ID, fromSchedulerTriggerSource(run.TriggerSource))
	if RoutineNotifyOn(routine.NotifyOn) == NotifyChangesOnly {
		b.WriteString("If nothing meaningful changed since the last run, respond briefly with 'No changes' and avoid unnecessary actions.\n")
	}
	if skillText != "" {
		b.WriteString("\n")
		b.WriteString(skillText)
		b.WriteString("\n")
	}
	b.WriteString("\nInstruction:\n")
	b.WriteString(strings.TrimSpace(routine.Instruction))
	if strings.TrimSpace(wrappedPayload) != "" {
		b.WriteString("\n\n")
		b.WriteString(wrappedPayload)
	}
	return b.String(), mode
}

package bots

// Service methods: handoffs and skills.

import (
	"context"
)

// ListHandoffs returns recent Hub-and-Spoke handoffs involving botID.
func (s *Service) ListHandoffs(ctx context.Context, botID string) ([]BotHandoff, error) {
	if _, err := s.store.GetBot(ctx, botID); err != nil {
		return nil, err
	}
	return s.store.ListHandoffsForBot(ctx, botID, 50)
}

// Skills CRUD pass-throughs.
func (s *Service) ListSkills(ctx context.Context) ([]BotSkill, error) {
	return s.store.ListSkills(ctx)
}

func (s *Service) GetSkill(ctx context.Context, id string) (BotSkill, error) {
	return s.store.GetSkill(ctx, id)
}

func (s *Service) CreateSkill(ctx context.Context, in CreateSkillInput) (BotSkill, error) {
	return s.store.CreateSkill(ctx, in)
}

func (s *Service) UpdateSkill(ctx context.Context, id string, in UpdateSkillInput) (BotSkill, error) {
	return s.store.UpdateSkill(ctx, id, in)
}

func (s *Service) DeleteSkill(ctx context.Context, id string) error {
	return s.store.DeleteSkill(ctx, id)
}

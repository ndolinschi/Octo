package bots

// Service methods: the bots computer: status, wake and reset.

import (
	"context"
)

// GetComputerStatus returns the current shared computer backend status.
func (s *Service) GetComputerStatus(ctx context.Context) (ComputerStatus, error) {
	st, err := s.computer.Status(ctx)
	if err != nil {
		return ComputerStatus{}, err
	}
	return toComputerStatus(st), nil
}

// WakeComputer wakes the shared computer backend and publishes computer.status.
func (s *Service) WakeComputer(ctx context.Context) (ComputerStatus, error) {
	st, err := s.computer.Wake(ctx)
	if err != nil {
		return ComputerStatus{}, err
	}
	out := toComputerStatus(st)
	s.events.PublishComputerStatus(out)
	return out, nil
}

// ResetComputerTemp clears the shared computer tmp/ directory and publishes computer.status.
func (s *Service) ResetComputerTemp(ctx context.Context) (ComputerStatus, error) {
	if err := s.computer.ResetTemp(ctx); err != nil {
		return ComputerStatus{}, err
	}
	out, err := s.GetComputerStatus(ctx)
	if err != nil {
		return ComputerStatus{}, err
	}
	s.events.PublishComputerStatus(out)
	return out, nil
}

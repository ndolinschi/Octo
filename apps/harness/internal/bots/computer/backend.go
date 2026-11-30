// Package computer defines the pluggable shared-computer workspace backend for Bots.
package computer

import (
	"context"
	"errors"
)

// State describes the lifecycle state of a Bots computer backend.
type State string

const (
	StateIdle   State = "idle"
	StateWaking State = "waking"
	StateActive State = "active"
	StateError  State = "error"
)

const (
	// KindLocalWorkspace identifies the local filesystem workspace backend.
	KindLocalWorkspace = "local_workspace"

	// DefaultHostProjectID is the internal project ID hosting bot sessions.
	DefaultHostProjectID = "__bots__"
)

var (
	// ErrInvalidPath indicates a path failed workspace confinement checks.
	ErrInvalidPath = errors.New("computer: invalid path")

	// ErrInvalidSlug indicates a bot slug is empty or unsafe as a directory name.
	ErrInvalidSlug = errors.New("computer: invalid bot slug")
)

// Status is the wire-facing computer status snapshot matching BotComputerStatus.
type Status struct {
	BackendKind   string   `json:"backend_kind"`
	State         State    `json:"state"`
	WorkspacePath string   `json:"workspace_path"`
	HostProjectID string   `json:"host_project_id"`
	ActiveBots    []string `json:"active_bots"`
	ActiveProcs   int      `json:"active_procs"`
	DiskUsedBytes int64    `json:"disk_used_bytes"`
	LastActiveAt  string   `json:"last_active_at,omitempty"`
	Error         string   `json:"error,omitempty"`
}

// Backend abstracts the shared computer workspace used by Bots.
// v1 ships LocalWorkspaceBackend; future backends (Docker/VM) implement this interface.
type Backend interface {
	Kind() string
	Status(ctx context.Context) (Status, error)
	EnsureReady(ctx context.Context, botSlug string) error
	Wake(ctx context.Context) (Status, error)
	MarkActive(botID string) (release func())
	WorkspaceRoot() string
	SharedDir() string
	BotDir(slug string) string
	ResolvePath(rel string) (string, error)
	ResetTemp(ctx context.Context) error
	SetOnStatus(fn func(Status))
}

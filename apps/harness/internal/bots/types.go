package bots

import (
	"crypto/rand"
	"errors"
	"strings"
	"time"
)

const HostProjectID = "__bots__"

var (
	ErrNotFound = errors.New("bots: not found")
	ErrConflict = errors.New("bots: conflict")
	ErrInvalid  = errors.New("bots: invalid input")
)

type BotRole string

const (
	RoleHub   BotRole = "hub"
	RoleSpoke BotRole = "spoke"
)

func (r BotRole) Valid() bool {
	return r == RoleHub || r == RoleSpoke
}

type AvatarIcon string

const (
	IconOrb      AvatarIcon = "orb"
	IconBlob     AvatarIcon = "blob"
	IconSplat    AvatarIcon = "splat"
	IconRect     AvatarIcon = "rect"
	IconPebble   AvatarIcon = "pebble"
	IconDiamond  AvatarIcon = "diamond"
	IconClover   AvatarIcon = "clover"
	IconHex      AvatarIcon = "hex"
	IconCircle   AvatarIcon = "circle"
	IconSquircle AvatarIcon = "squircle"
	IconCapsule  AvatarIcon = "capsule"
	IconTriangle AvatarIcon = "triangle"
	IconCloud    AvatarIcon = "cloud"
	IconDroplet  AvatarIcon = "droplet"
	// Legacy icon names remain valid for backward compatibility with existing stores.
	IconBot      AvatarIcon = "bot"
	IconSparkles AvatarIcon = "sparkles"
	IconTerminal AvatarIcon = "terminal"
	IconGlobe    AvatarIcon = "globe"
	IconShield   AvatarIcon = "shield"
	IconMail     AvatarIcon = "mail"
	IconRadar    AvatarIcon = "radar"
	IconCPU      AvatarIcon = "cpu"
	IconCode     AvatarIcon = "code"
	IconBook     AvatarIcon = "book"
)

func (i AvatarIcon) Valid() bool {
	switch i {
	case IconOrb, IconBlob, IconSplat, IconRect, IconPebble, IconDiamond, IconClover, IconHex,
		IconCircle, IconSquircle, IconCapsule, IconTriangle, IconCloud, IconDroplet,
		IconBot, IconSparkles, IconTerminal, IconGlobe, IconShield,
		IconMail, IconRadar, IconCPU, IconCode, IconBook:
		return true
	}
	style, seed, ok := strings.Cut(string(i), ":")
	if !ok || len(seed) == 0 || len(seed) > 48 {
		return false
	}
	switch style {
	case "grok", "bottts-neutral", "shapes", "glass", "thumbs":
	default:
		return false
	}
	for idx := 0; idx < len(seed); idx++ {
		c := seed[idx]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

type AvatarColor string

const (
	ColorIvory   AvatarColor = "ivory"
	ColorAccent  AvatarColor = "accent"
	ColorViolet  AvatarColor = "violet"
	ColorEmerald AvatarColor = "emerald"
	ColorAmber   AvatarColor = "amber"
	ColorRose    AvatarColor = "rose"
	ColorCyan    AvatarColor = "cyan"
	ColorSlate   AvatarColor = "slate"
	ColorOrange  AvatarColor = "orange"
	ColorPink    AvatarColor = "pink"
)

func (c AvatarColor) Valid() bool {
	switch c {
	case ColorIvory, ColorAccent, ColorViolet, ColorEmerald, ColorAmber, ColorRose, ColorCyan, ColorSlate, ColorOrange, ColorPink:
		return true
	default:
		return false
	}
}

type AccessMode string

const (
	AccessSupervised  AccessMode = "supervised"
	AccessAcceptEdits AccessMode = "accept_edits"
	AccessFull        AccessMode = "full"
)

func (m AccessMode) Valid() bool {
	return m == AccessSupervised || m == AccessAcceptEdits || m == AccessFull
}

type UnattendedPolicy string

const (
	UnattendedDraftOnly  UnattendedPolicy = "draft_only"
	UnattendedSupervised UnattendedPolicy = "supervised"
	UnattendedAutopilot  UnattendedPolicy = "autopilot"
)

func (p UnattendedPolicy) Valid() bool {
	return p == UnattendedDraftOnly || p == UnattendedSupervised || p == UnattendedAutopilot
}

type BotState string

const (
	StateIdle    BotState = "idle"
	StateWorking BotState = "working"
	StateWaiting BotState = "waiting"
	StateQueued  BotState = "queued"
	StateFailed  BotState = "failed"
	StateStopped BotState = "stopped"
)

type RoutineTriggerKind string

const (
	TriggerCron    RoutineTriggerKind = "cron"
	TriggerWebhook RoutineTriggerKind = "webhook"
	TriggerEvent   RoutineTriggerKind = "event"
)

func (k RoutineTriggerKind) Valid() bool {
	return k == TriggerCron || k == TriggerWebhook || k == TriggerEvent
}

type RoutineNotifyOn string

const (
	NotifyAlways      RoutineNotifyOn = "always"
	NotifyChangesOnly RoutineNotifyOn = "changes_only"
)

func (n RoutineNotifyOn) Valid() bool {
	return n == NotifyAlways || n == NotifyChangesOnly
}

type RoutineRunStatus string

const (
	RunQueued           RoutineRunStatus = "queued"
	RunRunning          RoutineRunStatus = "running"
	RunSucceeded        RoutineRunStatus = "succeeded"
	RunFailed           RoutineRunStatus = "failed"
	RunSkippedRateLimit RoutineRunStatus = "skipped_rate_limit"
)

func (s RoutineRunStatus) Valid() bool {
	switch s {
	case RunQueued, RunRunning, RunSucceeded, RunFailed, RunSkippedRateLimit:
		return true
	default:
		return false
	}
}

type RoutineTriggerSource string

const (
	SourceSchedule   RoutineTriggerSource = "schedule"
	SourceWebhook    RoutineTriggerSource = "webhook"
	SourceEvent      RoutineTriggerSource = "event"
	SourceManualTest RoutineTriggerSource = "manual_test"
)

func (s RoutineTriggerSource) Valid() bool {
	switch s {
	case SourceSchedule, SourceWebhook, SourceEvent, SourceManualTest:
		return true
	default:
		return false
	}
}

type HandoffStatus string

const (
	HandoffPending   HandoffStatus = "pending"
	HandoffRunning   HandoffStatus = "running"
	HandoffCompleted HandoffStatus = "completed"
	HandoffFailed    HandoffStatus = "failed"
)

func (s HandoffStatus) Valid() bool {
	switch s {
	case HandoffPending, HandoffRunning, HandoffCompleted, HandoffFailed:
		return true
	default:
		return false
	}
}

type LibraryKind string

const (
	LibraryMedia LibraryKind = "media"
	LibraryFile  LibraryKind = "file"
	LibraryPage  LibraryKind = "page"
	LibraryLink  LibraryKind = "link"
)

func (k LibraryKind) Valid() bool {
	return k == LibraryMedia || k == LibraryFile || k == LibraryPage || k == LibraryLink
}

type ComputerState string

const (
	ComputerIdle   ComputerState = "idle"
	ComputerWaking ComputerState = "waking"
	ComputerActive ComputerState = "active"
	ComputerError  ComputerState = "error"
)

type SuggestedAction struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Prompt      string `json:"prompt"`
}

type BotSuggestedAction = SuggestedAction

type Bot struct {
	ID                 string            `json:"id"`
	Slug               string            `json:"slug"`
	Name               string            `json:"name"`
	Role               BotRole           `json:"role"`
	Charter            string            `json:"charter"`
	AvatarIcon         AvatarIcon        `json:"avatar_icon"`
	AvatarColor        AvatarColor       `json:"avatar_color"`
	Pinned             bool              `json:"pinned"`
	Hidden             bool              `json:"hidden"`
	Enabled            bool              `json:"enabled"`
	Model              string            `json:"model"`
	AccessMode         AccessMode        `json:"access_mode"`
	UnattendedPolicy   UnattendedPolicy  `json:"unattended_policy"`
	SessionID          string            `json:"session_id"`
	HostProjectID      string            `json:"host_project_id"`
	LinkedProjects     []string          `json:"linked_projects"`
	State              BotState          `json:"state"`
	LastMessage        string            `json:"last_message,omitempty"`
	LastActivityAt     string            `json:"last_activity_at,omitempty"`
	PendingApprovals   int               `json:"pending_approvals"`
	PendingInputs      int               `json:"pending_inputs"`
	NeedsYou           bool              `json:"needs_you"`
	RoutineCount       int               `json:"routine_count"`
	ActiveRoutineCount int               `json:"active_routine_count"`
	LibraryCount       int               `json:"library_count"`
	SuggestedActions   []SuggestedAction `json:"suggested_actions,omitempty"`
	CreatedAt          string            `json:"created_at"`
	UpdatedAt          string            `json:"updated_at"`
}

type BotsSettings struct {
	Enabled                 bool             `json:"enabled"`
	HubBotID                string           `json:"hub_bot_id"`
	DelegationEnabled       bool             `json:"delegation_enabled"`
	MaxConcurrent           int              `json:"max_concurrent"`
	Timezone                string           `json:"timezone"`
	DefaultUnattendedPolicy UnattendedPolicy `json:"default_unattended_policy"`
	HourlyRoutineLimit      int              `json:"hourly_routine_limit"`
	PerRoutineHourlyLimit   int              `json:"per_routine_hourly_limit"`
}

func DefaultSettings() BotsSettings {
	return BotsSettings{
		Enabled:                 true,
		DelegationEnabled:       true,
		MaxConcurrent:           4,
		Timezone:                LocalTimezone(),
		DefaultUnattendedPolicy: UnattendedDraftOnly,
		HourlyRoutineLimit:      200,
		PerRoutineHourlyLimit:   60,
	}
}

type UpdateSettingsInput struct {
	Enabled                 *bool             `json:"enabled,omitempty"`
	HubBotID                *string           `json:"hub_bot_id,omitempty"`
	DelegationEnabled       *bool             `json:"delegation_enabled,omitempty"`
	MaxConcurrent           *int              `json:"max_concurrent,omitempty"`
	Timezone                *string           `json:"timezone,omitempty"`
	DefaultUnattendedPolicy *UnattendedPolicy `json:"default_unattended_policy,omitempty"`
	HourlyRoutineLimit      *int              `json:"hourly_routine_limit,omitempty"`
	PerRoutineHourlyLimit   *int              `json:"per_routine_hourly_limit,omitempty"`
}

type ComputerStatus struct {
	BackendKind   string        `json:"backend_kind"`
	State         ComputerState `json:"state"`
	WorkspacePath string        `json:"workspace_path"`
	HostProjectID string        `json:"host_project_id"`
	ActiveBots    []string      `json:"active_bots"`
	ActiveProcs   int           `json:"active_procs"`
	DiskUsedBytes int64         `json:"disk_used_bytes"`
	LastActiveAt  string        `json:"last_active_at,omitempty"`
	Error         string        `json:"error,omitempty"`
}

type BotComputerStatus = ComputerStatus

type CreateBotInput struct {
	Name             string           `json:"name"`
	Slug             string           `json:"slug,omitempty"`
	Role             BotRole          `json:"role,omitempty"`
	Charter          string           `json:"charter,omitempty"`
	TemplateID       string           `json:"template_id,omitempty"`
	AvatarIcon       AvatarIcon       `json:"avatar_icon,omitempty"`
	AvatarColor      AvatarColor      `json:"avatar_color,omitempty"`
	Pinned           *bool            `json:"pinned,omitempty"`
	Hidden           *bool            `json:"hidden,omitempty"`
	Enabled          *bool            `json:"enabled,omitempty"`
	Model            string           `json:"model,omitempty"`
	AccessMode       AccessMode       `json:"access_mode,omitempty"`
	UnattendedPolicy UnattendedPolicy `json:"unattended_policy,omitempty"`
	SessionID        string           `json:"session_id,omitempty"`
	LinkedProjects   []string         `json:"linked_projects,omitempty"`
}

type UpdateBotInput struct {
	Name             *string           `json:"name,omitempty"`
	Role             *BotRole          `json:"role,omitempty"`
	Charter          *string           `json:"charter,omitempty"`
	AvatarIcon       *AvatarIcon       `json:"avatar_icon,omitempty"`
	AvatarColor      *AvatarColor      `json:"avatar_color,omitempty"`
	Pinned           *bool             `json:"pinned,omitempty"`
	Hidden           *bool             `json:"hidden,omitempty"`
	Enabled          *bool             `json:"enabled,omitempty"`
	Model            *string           `json:"model,omitempty"`
	AccessMode       *AccessMode       `json:"access_mode,omitempty"`
	UnattendedPolicy *UnattendedPolicy `json:"unattended_policy,omitempty"`
	SessionID        *string           `json:"session_id,omitempty"`
	LinkedProjects   *[]string         `json:"linked_projects,omitempty"`
}

type BotRoutine struct {
	ID               string             `json:"id"`
	BotID            string             `json:"bot_id"`
	Name             string             `json:"name"`
	Instruction      string             `json:"instruction"`
	SkillID          string             `json:"skill_id,omitempty"`
	TriggerKind      RoutineTriggerKind `json:"trigger_kind"`
	CronExpr         string             `json:"cron_expr"`
	Timezone         string             `json:"timezone"`
	ScheduleSummary  string             `json:"schedule_summary"`
	HasWebhookSecret bool               `json:"has_webhook_secret"`
	WebhookSecretSHA string             `json:"-"`
	WebhookURL       string             `json:"webhook_url,omitempty"`
	EventFilter      map[string]string  `json:"event_filter,omitempty"`
	NotifyOn         RoutineNotifyOn    `json:"notify_on"`
	Enabled          bool               `json:"enabled"`
	LastRunAt        string             `json:"last_run_at,omitempty"`
	NextRunAt        string             `json:"next_run_at,omitempty"`
	LastStatus       RoutineRunStatus   `json:"last_status,omitempty"`
	CreatedAt        string             `json:"created_at"`
	UpdatedAt        string             `json:"updated_at"`
}

type CreateRoutineInput struct {
	Name             string             `json:"name"`
	Instruction      string             `json:"instruction"`
	SkillID          string             `json:"skill_id,omitempty"`
	TriggerKind      RoutineTriggerKind `json:"trigger_kind"`
	CronExpr         string             `json:"cron_expr,omitempty"`
	Timezone         string             `json:"timezone,omitempty"`
	ScheduleSummary  string             `json:"schedule_summary,omitempty"`
	WebhookSecretSHA string             `json:"-"`
	EventFilter      map[string]string  `json:"event_filter,omitempty"`
	NotifyOn         RoutineNotifyOn    `json:"notify_on,omitempty"`
	Enabled          *bool              `json:"enabled,omitempty"`
	NextRunAt        string             `json:"next_run_at,omitempty"`
}

type UpdateRoutineInput struct {
	Name            *string             `json:"name,omitempty"`
	Instruction     *string             `json:"instruction,omitempty"`
	SkillID         *string             `json:"skill_id,omitempty"`
	TriggerKind     *RoutineTriggerKind `json:"trigger_kind,omitempty"`
	CronExpr        *string             `json:"cron_expr,omitempty"`
	Timezone        *string             `json:"timezone,omitempty"`
	ScheduleSummary *string             `json:"schedule_summary,omitempty"`
	EventFilter     *map[string]string  `json:"event_filter,omitempty"`
	NotifyOn        *RoutineNotifyOn    `json:"notify_on,omitempty"`
	Enabled         *bool               `json:"enabled,omitempty"`
	LastRunAt       *string             `json:"last_run_at,omitempty"`
	NextRunAt       *string             `json:"next_run_at,omitempty"`
	LastStatus      *RoutineRunStatus   `json:"last_status,omitempty"`
}

type BotRoutineRun struct {
	ID             string               `json:"id"`
	RoutineID      string               `json:"routine_id"`
	RoutineName    string               `json:"routine_name,omitempty"`
	BotID          string               `json:"bot_id"`
	TriggerSource  RoutineTriggerSource `json:"trigger_source"`
	Status         RoutineRunStatus     `json:"status"`
	TurnMessageID  *int64               `json:"turn_message_id,omitempty"`
	PayloadPreview string               `json:"payload_preview,omitempty"`
	Summary        string               `json:"summary,omitempty"`
	Error          string               `json:"error,omitempty"`
	StartedAt      string               `json:"started_at"`
	FinishedAt     string               `json:"finished_at,omitempty"`
}

type UpdateRoutineRunInput struct {
	Status         *RoutineRunStatus
	TurnMessageID  *int64
	PayloadPreview *string
	Summary        *string
	Error          *string
	FinishedAt     *string
}

type BotHandoff struct {
	ID                 string        `json:"id"`
	FromBotID          string        `json:"from_bot_id"`
	FromBotName        string        `json:"from_bot_name,omitempty"`
	ToBotID            string        `json:"to_bot_id"`
	ToBotName          string        `json:"to_bot_name,omitempty"`
	Title              string        `json:"title"`
	Brief              string        `json:"brief"`
	ArtifactPaths      []string      `json:"artifact_paths"`
	AcceptanceCriteria string        `json:"acceptance_criteria,omitempty"`
	Status             HandoffStatus `json:"status"`
	RequestMessageID   *int64        `json:"request_message_id,omitempty"`
	ResponseMessageID  *int64        `json:"response_message_id,omitempty"`
	ResultSummary      string        `json:"result_summary,omitempty"`
	CreatedAt          string        `json:"created_at"`
	UpdatedAt          string        `json:"updated_at"`
}

type CreateHandoffInput struct {
	FromBotID          string
	ToBotID            string
	Title              string
	Brief              string
	ArtifactPaths      []string
	AcceptanceCriteria string
	Status             HandoffStatus
	RequestMessageID   *int64
}

type UpdateHandoffInput struct {
	Status            *HandoffStatus
	ArtifactPaths     *[]string
	RequestMessageID  *int64
	ResponseMessageID *int64
	ResultSummary     *string
}

type BotLibraryItem struct {
	ID          string      `json:"id"`
	BotID       string      `json:"bot_id"`
	Kind        LibraryKind `json:"kind"`
	Title       string      `json:"title"`
	PathOrURL   string      `json:"path_or_url"`
	MimeType    string      `json:"mime_type,omitempty"`
	SizeBytes   int64       `json:"size_bytes"`
	MessageID   *int64      `json:"message_id,omitempty"`
	Pinned      bool        `json:"pinned"`
	PreviewURL  string      `json:"preview_url,omitempty"`
	PreviewText string      `json:"preview_text,omitempty"`
	CreatedAt   string      `json:"created_at"`
}

type CreateLibraryItemInput struct {
	Kind        LibraryKind `json:"kind"`
	Title       string      `json:"title"`
	PathOrURL   string      `json:"path_or_url"`
	MimeType    string      `json:"mime_type,omitempty"`
	SizeBytes   int64       `json:"size_bytes,omitempty"`
	MessageID   *int64      `json:"message_id,omitempty"`
	Pinned      bool        `json:"pinned,omitempty"`
	PreviewURL  string      `json:"preview_url,omitempty"`
	PreviewText string      `json:"preview_text,omitempty"`
}

type UpdateLibraryItemInput struct {
	Pinned *bool   `json:"pinned,omitempty"`
	Title  *string `json:"title,omitempty"`
}

type LibraryFilter struct {
	Kind   LibraryKind
	Pinned *bool
	Query  string
	Limit  int
}

type BotSkill struct {
	ID               string `json:"id"`
	Slug             string `json:"slug"`
	Name             string `json:"name"`
	Description      string `json:"description"`
	Scope            string `json:"scope"`
	InstructionsMD   string `json:"instructions_md"`
	RequiresApproval bool   `json:"requires_approval"`
	CreatedAt        string `json:"created_at"`
	UpdatedAt        string `json:"updated_at"`
}

type CreateSkillInput struct {
	Name             string `json:"name"`
	Slug             string `json:"slug,omitempty"`
	Description      string `json:"description"`
	Scope            string `json:"scope,omitempty"`
	InstructionsMD   string `json:"instructions_md"`
	RequiresApproval bool   `json:"requires_approval,omitempty"`
}

type UpdateSkillInput struct {
	Name             *string `json:"name,omitempty"`
	Description      *string `json:"description,omitempty"`
	Scope            *string `json:"scope,omitempty"`
	InstructionsMD   *string `json:"instructions_md,omitempty"`
	RequiresApproval *bool   `json:"requires_approval,omitempty"`
}

func NewID(prefix string) string {
	return prefix + "_" + strings.ToLower(rand.Text()[:16])
}

// Now returns a fixed-width RFC 3339 UTC timestamp that sorts lexically.
func Now() string { return Stamp(time.Now()) }

// Stamp formats t to match stored RFC 3339 UTC timestamps.
func Stamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z07:00") }

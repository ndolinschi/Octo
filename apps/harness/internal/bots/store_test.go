package bots

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	st, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() {
		if err := st.Close(); err != nil {
			t.Errorf("Close store: %v", err)
		}
	})
	return st
}

func TestOpenStorePragmasPermissionsAndNewerSchema(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}

	var mode string
	if err := st.db.QueryRowContext(ctx, `PRAGMA journal_mode`).Scan(&mode); err != nil {
		t.Fatalf("PRAGMA journal_mode: %v", err)
	}
	if mode != "wal" {
		t.Fatalf("journal_mode = %q, want wal", mode)
	}

	var fk, ver int
	if err := st.db.QueryRowContext(ctx, `PRAGMA foreign_keys`).Scan(&fk); err != nil {
		t.Fatalf("PRAGMA foreign_keys: %v", err)
	}
	if fk != 1 {
		t.Fatalf("foreign_keys = %d, want 1", fk)
	}
	if err := st.db.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&ver); err != nil {
		t.Fatalf("PRAGMA user_version: %v", err)
	}
	if ver != SchemaVersion {
		t.Fatalf("user_version = %d, want %d", ver, SchemaVersion)
	}

	if runtime.GOOS != "windows" {
		fi, err := os.Stat(st.Path())
		if err != nil {
			t.Fatalf("stat db: %v", err)
		}
		if got := fi.Mode().Perm(); got != 0o600 {
			t.Fatalf("db file mode = %o, want 0600", got)
		}
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	// Simulate a database created by a newer binary and verify OpenStore refuses without mutating it.
	newerDir := t.TempDir()
	newerPath := filepath.Join(newerDir, "bots.sqlite")
	rawDB, err := sql.Open("sqlite", newerPath)
	if err != nil {
		t.Fatalf("open raw sqlite: %v", err)
	}
	if _, err := rawDB.Exec(`CREATE TABLE future_tbl (id TEXT PRIMARY KEY); PRAGMA user_version = 99;`); err != nil {
		t.Fatalf("seed future db: %v", err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatalf("close raw db: %v", err)
	}
	beforeBytes, err := os.ReadFile(newerPath)
	if err != nil {
		t.Fatalf("read before bytes: %v", err)
	}

	_, err = OpenStore(newerDir)
	var newerErr *NewerSchemaError
	if !errors.As(err, &newerErr) {
		t.Fatalf("OpenStore(newer) err = %v, want *NewerSchemaError", err)
	}
	if newerErr.Version != 99 {
		t.Fatalf("NewerSchemaError.Version = %d, want 99", newerErr.Version)
	}
	afterBytes, err := os.ReadFile(newerPath)
	if err != nil {
		t.Fatalf("read after bytes: %v", err)
	}
	if !bytes.Equal(beforeBytes, afterBytes) {
		t.Fatalf("newer schema database was modified on disk")
	}
}

func TestSettingsCRUD(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	got, err := st.GetSettings(ctx)
	if err != nil {
		t.Fatalf("GetSettings: %v", err)
	}
	want := DefaultSettings()
	if got != want {
		t.Fatalf("default settings = %+v, want %+v", got, want)
	}

	disabled := false
	maxConc := 6
	tz := "America/Los_Angeles"
	policy := UnattendedSupervised
	hourly := 150
	perRoutine := 30
	updated, err := st.UpdateSettings(ctx, UpdateSettingsInput{
		Enabled:                 &disabled,
		MaxConcurrent:           &maxConc,
		Timezone:                &tz,
		DefaultUnattendedPolicy: &policy,
		HourlyRoutineLimit:      &hourly,
		PerRoutineHourlyLimit:   &perRoutine,
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	if updated.Enabled || updated.MaxConcurrent != 6 || updated.Timezone != tz ||
		updated.DefaultUnattendedPolicy != UnattendedSupervised ||
		updated.HourlyRoutineLimit != 150 || updated.PerRoutineHourlyLimit != 30 {
		t.Fatalf("unexpected updated settings: %+v", updated)
	}

	zero := 0
	if _, err := st.UpdateSettings(ctx, UpdateSettingsInput{MaxConcurrent: &zero}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for max_concurrent=0, got %v", err)
	}
	badPolicy := UnattendedPolicy("yolo")
	if _, err := st.UpdateSettings(ctx, UpdateSettingsInput{DefaultUnattendedPolicy: &badPolicy}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad policy, got %v", err)
	}
}

func TestSlugifyTable(t *testing.T) {
	cases := []struct {
		raw      string
		fallback string
		want     string
	}{
		{"Octo Hub", "bot", "octo-hub"},
		{"  Repo & CI Engineer!! ", "bot", "repo-ci-engineer"},
		{"---", "bot", "bot"},
		{"Digest_Watch 2.0", "bot", "digest-watch-2-0"},
	}
	for _, tc := range cases {
		if got := slugify(tc.raw, tc.fallback); got != tc.want {
			t.Errorf("slugify(%q, %q) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
		}
	}
}

func TestBotsCRUDHubPromotionAndCascade(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	hub1, err := st.CreateBot(ctx, CreateBotInput{
		Name:           "Octo Hub",
		Role:           RoleHub,
		Charter:        "Chief of staff",
		AvatarIcon:     IconSparkles,
		AvatarColor:    ColorViolet,
		SessionID:      "ses_hub1",
		LinkedProjects: []string{"prj_a", "prj_a", " prj_b "},
	})
	if err != nil {
		t.Fatalf("CreateBot hub1: %v", err)
	}
	if hub1.Slug != "octo-hub" || hub1.Role != RoleHub || len(hub1.LinkedProjects) != 2 {
		t.Fatalf("unexpected hub1: %+v", hub1)
	}

	settings, err := st.GetSettings(ctx)
	if err != nil {
		t.Fatalf("GetSettings: %v", err)
	}
	if settings.HubBotID != hub1.ID {
		t.Fatalf("hub_bot_id = %q, want %q", settings.HubBotID, hub1.ID)
	}

	// Deduplicated slug and lookup helpers.
	dup, err := st.CreateBot(ctx, CreateBotInput{Name: "Octo Hub", SessionID: "ses_dup"})
	if err != nil {
		t.Fatalf("CreateBot dup: %v", err)
	}
	if dup.Slug != "octo-hub-2" {
		t.Fatalf("dup.Slug = %q, want octo-hub-2", dup.Slug)
	}
	bySlug, err := st.GetBotBySlug(ctx, "octo-hub-2")
	if err != nil || bySlug.ID != dup.ID {
		t.Fatalf("GetBotBySlug = (%+v, %v), want %s", bySlug, err, dup.ID)
	}
	bySes, err := st.GetBotBySession(ctx, "ses_hub1")
	if err != nil || bySes.ID != hub1.ID {
		t.Fatalf("GetBotBySession = (%+v, %v), want %s", bySes, err, hub1.ID)
	}

	// Promoting dup to hub atomically demotes hub1 and updates bots_settings.hub_bot_id.
	hubRole := RoleHub
	pinned := true
	promoted, err := st.UpdateBot(ctx, dup.ID, UpdateBotInput{Role: &hubRole, Pinned: &pinned})
	if err != nil {
		t.Fatalf("UpdateBot promote: %v", err)
	}
	if promoted.Role != RoleHub || !promoted.Pinned {
		t.Fatalf("unexpected promoted bot: %+v", promoted)
	}
	reloadedHub1, err := st.GetBot(ctx, hub1.ID)
	if err != nil {
		t.Fatalf("GetBot hub1: %v", err)
	}
	if reloadedHub1.Role != RoleSpoke {
		t.Fatalf("old hub role = %q, want spoke", reloadedHub1.Role)
	}
	settings, err = st.GetSettings(ctx)
	if err != nil {
		t.Fatalf("GetSettings: %v", err)
	}
	if settings.HubBotID != dup.ID {
		t.Fatalf("hub_bot_id = %q, want %q", settings.HubBotID, dup.ID)
	}

	// Attach a routine and library item to dup, then delete dup and verify cascade + hub_bot_id clear.
	rtn, err := st.CreateRoutine(ctx, dup.ID, CreateRoutineInput{
		Name:        "Check",
		Instruction: "Run check",
		TriggerKind: TriggerCron,
		CronExpr:    "0 9 * * *",
	})
	if err != nil {
		t.Fatalf("CreateRoutine: %v", err)
	}
	item, err := st.CreateLibraryItem(ctx, dup.ID, CreateLibraryItemInput{
		Kind:      LibraryFile,
		Title:     "Report.md",
		PathOrURL: "bots/octo-hub-2/Report.md",
	})
	if err != nil {
		t.Fatalf("CreateLibraryItem: %v", err)
	}
	withCounts, err := st.GetBot(ctx, dup.ID)
	if err != nil {
		t.Fatalf("GetBot counts: %v", err)
	}
	if withCounts.RoutineCount != 1 || withCounts.ActiveRoutineCount != 1 || withCounts.LibraryCount != 1 {
		t.Fatalf("unexpected bot counts: %+v", withCounts)
	}

	if err := st.DeleteBot(ctx, dup.ID); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	settings, err = st.GetSettings(ctx)
	if err != nil {
		t.Fatalf("GetSettings after delete: %v", err)
	}
	if settings.HubBotID != "" {
		t.Fatalf("hub_bot_id after hub delete = %q, want empty", settings.HubBotID)
	}
	if _, err := st.GetRoutine(ctx, rtn.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected routine cascade delete, got %v", err)
	}
	if _, err := st.GetLibraryItem(ctx, item.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected library cascade delete, got %v", err)
	}
}

func TestRoutinesRunsPruningRecoveryAndRateLimit(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	botA, err := st.CreateBot(ctx, CreateBotInput{Name: "Engineer"})
	if err != nil {
		t.Fatalf("CreateBot A: %v", err)
	}
	disabled := false
	botB, err := st.CreateBot(ctx, CreateBotInput{Name: "Paused Bot", Enabled: &disabled})
	if err != nil {
		t.Fatalf("CreateBot B: %v", err)
	}

	r1, err := st.CreateRoutine(ctx, botA.ID, CreateRoutineInput{
		Name:            "Webhook watch",
		Instruction:     "Inspect incoming payload",
		TriggerKind:     TriggerWebhook,
		ScheduleSummary: "On webhook",
		EventFilter:     map[string]string{"repo": "ndolinschi/Octo"},
	})
	if err != nil {
		t.Fatalf("CreateRoutine r1: %v", err)
	}
	r1, err = st.SetRoutineWebhookSecretHash(ctx, r1.ID, "deadbeefcafe")
	if err != nil {
		t.Fatalf("SetRoutineWebhookSecretHash: %v", err)
	}
	if !r1.HasWebhookSecret || r1.WebhookURL != "/v1/webhooks/routines/"+r1.ID {
		t.Fatalf("unexpected webhook routine: %+v", r1)
	}
	// Verify webhook_secret_sha is never serialized into JSON.
	rawJSON, err := json.Marshal(r1)
	if err != nil {
		t.Fatalf("marshal routine: %v", err)
	}
	if bytes.Contains(rawJSON, []byte("deadbeefcafe")) {
		t.Fatalf("routine JSON leaked webhook secret hash: %s", rawJSON)
	}

	// Routine on disabled bot should be excluded from ListAllEnabledRoutines.
	if _, err := st.CreateRoutine(ctx, botB.ID, CreateRoutineInput{
		Name:        "Disabled bot routine",
		Instruction: "Do nothing",
		TriggerKind: TriggerCron,
	}); err != nil {
		t.Fatalf("CreateRoutine on disabled bot: %v", err)
	}
	enabledRoutines, err := st.ListAllEnabledRoutines(ctx)
	if err != nil {
		t.Fatalf("ListAllEnabledRoutines: %v", err)
	}
	if len(enabledRoutines) != 1 || enabledRoutines[0].ID != r1.ID {
		t.Fatalf("ListAllEnabledRoutines = %+v, want only %s", enabledRoutines, r1.ID)
	}

	// Record 25 runs and verify pruning to newest 20.
	base := time.Now().UTC().Add(-30 * time.Minute)
	for i := range 25 {
		status := RunSucceeded
		if i == 24 {
			status = RunRunning
		}
		_, err := st.RecordRoutineRun(ctx, BotRoutineRun{
			RoutineID:     r1.ID,
			BotID:         botA.ID,
			TriggerSource: SourceWebhook,
			Status:        status,
			Summary:       fmt.Sprintf("run-%02d", i),
			StartedAt:     Stamp(base.Add(time.Duration(i) * time.Second)),
		})
		if err != nil {
			t.Fatalf("RecordRoutineRun %d: %v", i, err)
		}
	}
	runs, err := st.ListRoutineRuns(ctx, r1.ID)
	if err != nil {
		t.Fatalf("ListRoutineRuns: %v", err)
	}
	if len(runs) != 20 {
		t.Fatalf("len(runs) = %d, want 20", len(runs))
	}
	if runs[0].Summary != "run-24" || runs[19].Summary != "run-05" || runs[0].RoutineName != r1.Name {
		t.Fatalf("unexpected run ordering/prune: first=%+v last=%+v", runs[0], runs[19])
	}

	// Skipped rate-limit run should not increase CountRunsSince.
	if _, err := st.RecordRoutineRun(ctx, BotRoutineRun{
		RoutineID:     r1.ID,
		BotID:         botA.ID,
		TriggerSource: SourceWebhook,
		Status:        RunSkippedRateLimit,
		StartedAt:     Stamp(time.Now().UTC()),
	}); err != nil {
		t.Fatalf("RecordRoutineRun skipped: %v", err)
	}
	perCount, err := st.CountRunsSince(ctx, base.Add(-time.Minute), r1.ID)
	if err != nil {
		t.Fatalf("CountRunsSince per-routine: %v", err)
	}
	globalCount, err := st.CountRunsSince(ctx, base.Add(-time.Minute), "")
	if err != nil {
		t.Fatalf("CountRunsSince global: %v", err)
	}
	// All 25 non-skipped runs occurred within the last hour and must remain counted
	// despite the 20-row ListRoutineRuns display cap and the skipped_rate_limit insert.
	if perCount != 25 || globalCount != 25 {
		t.Fatalf("CountRunsSince = (per=%d, global=%d), want (25, 25)", perCount, globalCount)
	}

	// RecoverInterruptedRuns marks the running run (run-24) as failed.
	recovered, err := st.RecoverInterruptedRuns(ctx)
	if err != nil {
		t.Fatalf("RecoverInterruptedRuns: %v", err)
	}
	if recovered != 1 {
		t.Fatalf("recovered = %d, want 1", recovered)
	}
	updatedRun, err := st.UpdateRoutineRun(ctx, runs[0].ID, UpdateRoutineRunInput{
		Summary: ptr("recovered-summary"),
	})
	if err != nil {
		t.Fatalf("UpdateRoutineRun: %v", err)
	}
	if updatedRun.Status != RunFailed || updatedRun.FinishedAt == "" || updatedRun.Summary != "recovered-summary" {
		t.Fatalf("unexpected recovered run: %+v", updatedRun)
	}
}

func TestHandoffsLibrarySkillsAndTemplates(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	hub, err := st.CreateBot(ctx, CreateBotInput{Name: "Octo Hub", Role: RoleHub})
	if err != nil {
		t.Fatalf("CreateBot hub: %v", err)
	}
	spoke, err := st.CreateBot(ctx, CreateBotInput{Name: "Octo Bot", Role: RoleSpoke})
	if err != nil {
		t.Fatalf("CreateBot spoke: %v", err)
	}

	reqMsg := int64(42)
	h, err := st.CreateHandoff(ctx, CreateHandoffInput{
		FromBotID:          hub.ID,
		ToBotID:            spoke.ID,
		Title:              "Run QA pass 6",
		Brief:              "Verify provider settings layout",
		ArtifactPaths:      []string{"/workspace/shared/pr61-notes.md"},
		AcceptanceCriteria: "Markdown report in Library",
		RequestMessageID:   &reqMsg,
	})
	if err != nil {
		t.Fatalf("CreateHandoff: %v", err)
	}
	if h.FromBotName != "Octo Hub" || h.ToBotName != "Octo Bot" || h.Status != HandoffPending {
		t.Fatalf("unexpected handoff: %+v", h)
	}

	doneStatus := HandoffCompleted
	resMsg := int64(57)
	h, err = st.UpdateHandoff(ctx, h.ID, UpdateHandoffInput{
		Status:            &doneStatus,
		ResponseMessageID: &resMsg,
		ResultSummary:     ptr("0 regressions"),
	})
	if err != nil {
		t.Fatalf("UpdateHandoff: %v", err)
	}
	if h.Status != HandoffCompleted || h.ResponseMessageID == nil || *h.ResponseMessageID != 57 {
		t.Fatalf("unexpected updated handoff: %+v", h)
	}
	forSpoke, err := st.ListHandoffsForBot(ctx, spoke.ID, 10)
	if err != nil || len(forSpoke) != 1 || forSpoke[0].ID != h.ID {
		t.Fatalf("ListHandoffsForBot(spoke) = (%+v, %v)", forSpoke, err)
	}

	// Library filtering: kind, pinned, case-insensitive query + LIKE wildcard escaping.
	i1, err := st.CreateLibraryItem(ctx, spoke.ID, CreateLibraryItemInput{
		Kind:      LibraryFile,
		Title:     "QA_PASS6.md",
		PathOrURL: "bots/octo-bot/QA_PASS6.md",
		MimeType:  "text/markdown",
		SizeBytes: 4820,
		MessageID: &resMsg,
	})
	if err != nil {
		t.Fatalf("CreateLibraryItem i1: %v", err)
	}
	_, err = st.CreateLibraryItem(ctx, spoke.ID, CreateLibraryItemInput{
		Kind:      LibraryLink,
		Title:     "Release Notes 100%",
		PathOrURL: "https://example.com/releases",
		Pinned:    true,
	})
	if err != nil {
		t.Fatalf("CreateLibraryItem i2: %v", err)
	}
	pinTrue := true
	if _, err := st.UpdateLibraryItem(ctx, i1.ID, UpdateLibraryItemInput{Pinned: &pinTrue}); err != nil {
		t.Fatalf("UpdateLibraryItem: %v", err)
	}
	files, err := st.ListLibraryItems(ctx, spoke.ID, LibraryFilter{Kind: LibraryFile, Pinned: &pinTrue, Query: "qa_pass"})
	if err != nil || len(files) != 1 || files[0].ID != i1.ID {
		t.Fatalf("ListLibraryItems filtered = (%+v, %v)", files, err)
	}
	percentMatch, err := st.ListLibraryItems(ctx, spoke.ID, LibraryFilter{Query: "100%"})
	if err != nil || len(percentMatch) != 1 || percentMatch[0].Kind != LibraryLink {
		t.Fatalf("ListLibraryItems literal percent = (%+v, %v)", percentMatch, err)
	}
	if err := st.DeleteLibraryItem(ctx, i1.ID); err != nil {
		t.Fatalf("DeleteLibraryItem: %v", err)
	}

	// Skills CRUD & slug deduplication.
	sk1, err := st.CreateSkill(ctx, CreateSkillInput{
		Name:             "PR Triage",
		Description:      "Summarize open PRs",
		InstructionsMD:   "1. List PRs\n2. Check CI",
		RequiresApproval: true,
	})
	if err != nil {
		t.Fatalf("CreateSkill 1: %v", err)
	}
	sk2, err := st.CreateSkill(ctx, CreateSkillInput{
		Name:           "PR Triage",
		Description:    "Variant",
		InstructionsMD: "Check drafts",
	})
	if err != nil {
		t.Fatalf("CreateSkill 2: %v", err)
	}
	if sk1.Slug != "pr-triage" || sk2.Slug != "pr-triage-2" || sk1.Scope != "all" {
		t.Fatalf("unexpected skills: %+v %+v", sk1, sk2)
	}
	sk1, err = st.UpdateSkill(ctx, sk1.ID, UpdateSkillInput{Description: ptr("Updated desc")})
	if err != nil || sk1.Description != "Updated desc" {
		t.Fatalf("UpdateSkill = (%+v, %v)", sk1, err)
	}
	skills, err := st.ListSkills(ctx)
	if err != nil || len(skills) != 2 {
		t.Fatalf("ListSkills = (%+v, %v)", skills, err)
	}
	if err := st.DeleteSkill(ctx, sk2.ID); err != nil {
		t.Fatalf("DeleteSkill: %v", err)
	}

	// Templates validation.
	tpls := DefaultTemplates()
	if len(tpls) != 4 {
		t.Fatalf("len(DefaultTemplates()) = %d, want 4", len(tpls))
	}
	seen := make(map[string]bool)
	for _, tpl := range tpls {
		if tpl.ID == "" || seen[tpl.ID] || !tpl.Role.Valid() || !tpl.AvatarIcon.Valid() ||
			!tpl.AvatarColor.Valid() || !tpl.AccessMode.Valid() || !tpl.UnattendedPolicy.Valid() {
			t.Fatalf("invalid template: %+v", tpl)
		}
		seen[tpl.ID] = true
		if _, ok := TemplateByID(tpl.ID); !ok {
			t.Fatalf("TemplateByID(%q) returned false", tpl.ID)
		}
	}
}

func TestJSONContractKeys(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	b, err := st.CreateBot(ctx, CreateBotInput{Name: "Contract Bot", Role: RoleHub})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatalf("marshal bot: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("unmarshal bot: %v", err)
	}
	for _, key := range []string{
		"id", "slug", "name", "role", "charter", "avatar_icon", "avatar_color",
		"pinned", "hidden", "enabled", "model", "access_mode", "unattended_policy",
		"session_id", "host_project_id", "linked_projects", "state",
		"pending_approvals", "pending_inputs", "needs_you",
		"routine_count", "active_routine_count", "library_count",
		"created_at", "updated_at",
	} {
		if _, ok := m[key]; !ok {
			t.Errorf("Bot JSON missing key %q", key)
		}
	}
	if _, isSlice := m["linked_projects"].([]any); !isSlice {
		t.Errorf("Bot.linked_projects serialized as %T, want JSON array", m["linked_projects"])
	}
}

func TestRoutineRunPruningPreservesHourlyRateLimitWindow(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	bot, err := st.CreateBot(ctx, CreateBotInput{Name: "Rate Bot"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	rtn, err := st.CreateRoutine(ctx, bot.ID, CreateRoutineInput{
		Name:        "Webhook Monitor",
		Instruction: "Inspect event",
		TriggerKind: TriggerWebhook,
	})
	if err != nil {
		t.Fatalf("CreateRoutine: %v", err)
	}

	base := time.Now().UTC().Truncate(time.Second)

	// Record 5 old runs (>2 hours ago) that should be pruned once >20 newer runs exist.
	for i := 0; i < 5; i++ {
		ts := base.Add(-3*time.Hour + time.Duration(i)*time.Minute)
		if _, err := st.RecordRoutineRun(ctx, BotRoutineRun{
			RoutineID:     rtn.ID,
			BotID:         bot.ID,
			TriggerSource: SourceWebhook,
			Status:        RunSucceeded,
			StartedAt:     ts.Format(time.RFC3339Nano),
			FinishedAt:    ts.Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatalf("RecordRoutineRun old %d: %v", i, err)
		}
	}

	// Record 20 completed runs within the last hour, followed by 25 skipped_rate_limit runs.
	// Pruning must NOT evict the completed runs inside the 1-hour window.
	for i := 0; i < 20; i++ {
		ts := base.Add(-30*time.Minute + time.Duration(i)*time.Second)
		if _, err := st.RecordRoutineRun(ctx, BotRoutineRun{
			RoutineID:     rtn.ID,
			BotID:         bot.ID,
			TriggerSource: SourceWebhook,
			Status:        RunSucceeded,
			StartedAt:     ts.Format(time.RFC3339Nano),
			FinishedAt:    ts.Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatalf("RecordRoutineRun completed %d: %v", i, err)
		}
	}
	for i := 0; i < 25; i++ {
		ts := base.Add(-5*time.Minute + time.Duration(i)*time.Second)
		if _, err := st.RecordRoutineRun(ctx, BotRoutineRun{
			RoutineID:     rtn.ID,
			BotID:         bot.ID,
			TriggerSource: SourceWebhook,
			Status:        RunSkippedRateLimit,
			StartedAt:     ts.Format(time.RFC3339Nano),
			FinishedAt:    ts.Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatalf("RecordRoutineRun skipped %d: %v", i, err)
		}
	}

	since := base.Add(-time.Hour)
	count, err := st.CountRunsSince(ctx, since, rtn.ID)
	if err != nil {
		t.Fatalf("CountRunsSince: %v", err)
	}
	if count != 20 {
		t.Fatalf("CountRunsSince(1h) = %d, want 20 (rate-limit burst must not prune recent completed runs)", count)
	}

	// ListRoutineRuns still enforces the 20-row history display cap.
	listed, err := st.ListRoutineRuns(ctx, rtn.ID)
	if err != nil {
		t.Fatalf("ListRoutineRuns: %v", err)
	}
	if len(listed) != 20 {
		t.Fatalf("len(ListRoutineRuns) = %d, want 20", len(listed))
	}

	// Old runs outside the 1-hour window should have been pruned.
	var oldRemaining int
	if err := st.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM bot_routine_runs WHERE routine_id = ? AND started_at < ?`,
		rtn.ID, since.Format(time.RFC3339Nano)).Scan(&oldRemaining); err != nil {
		t.Fatalf("count old runs: %v", err)
	}
	if oldRemaining != 0 {
		t.Fatalf("old runs remaining = %d, want 0", oldRemaining)
	}
}

func ptr[T any](v T) *T { return &v }

func TestFreshBotsDatabaseHasSchema2RoutineIndexes(t *testing.T) {
	st := openTestStore(t)
	assertRoutineIndexSQL(t, st.db, "idx_bot_routines_bot", "bot_id, enabled, created_at")
	assertRoutineIndexSQL(t, st.db, "idx_bot_routines_enabled", "enabled, trigger_kind, next_run_at")
	var ver int
	if err := st.db.QueryRowContext(context.Background(), `PRAGMA user_version`).Scan(&ver); err != nil || ver != SchemaVersion {
		t.Fatalf("user_version = %d %v, want %d", ver, err, SchemaVersion)
	}
}

func TestMigrateV2RebuildsRenamedRoutineIndexes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bots.sqlite")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	// A schema-1 database as an older binary left it: the two indexes keep their original columns.
	if _, err := raw.Exec(`
CREATE TABLE bot_routines (
	id TEXT PRIMARY KEY,
	bot_id TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1,
	trigger_kind TEXT NOT NULL DEFAULT '',
	next_run_at TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX idx_bot_routines_bot ON bot_routines(bot_id, created_at);
CREATE INDEX idx_bot_routines_enabled ON bot_routines(enabled, trigger_kind);
PRAGMA user_version = 1;
`); err != nil {
		t.Fatalf("seed v1: %v", err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	st, err := OpenStore(dir)
	if err != nil {
		t.Fatalf("OpenStore upgrades schema 1: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	var ver int
	if err := st.db.QueryRowContext(context.Background(), `PRAGMA user_version`).Scan(&ver); err != nil || ver != SchemaVersion {
		t.Fatalf("user_version = %d %v, want %d", ver, err, SchemaVersion)
	}
	assertRoutineIndexSQL(t, st.db, "idx_bot_routines_bot", "bot_id, enabled, created_at")
	assertRoutineIndexSQL(t, st.db, "idx_bot_routines_enabled", "enabled, trigger_kind, next_run_at")
}

func assertRoutineIndexSQL(t *testing.T, db *sql.DB, name, cols string) {
	t.Helper()
	var sqlText string
	if err := db.QueryRowContext(context.Background(), `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`, name).Scan(&sqlText); err != nil {
		t.Fatalf("index %s: %v", name, err)
	}
	if !strings.Contains(sqlText, cols) {
		t.Fatalf("index %s = %q, want columns %s", name, sqlText, cols)
	}
}

func TestAvatarIconValid(t *testing.T) {
	valid := []AvatarIcon{
		IconOrb,
		IconBlob,
		IconSparkles,
		"bottts-neutral:nova",
		"shapes:prism_01",
		"glass:aurora-2",
		"thumbs:Spark99",
		AvatarIcon("bottts-neutral:" + strings.Repeat("a", 48)),
	}
	for _, icon := range valid {
		if !icon.Valid() {
			t.Errorf("AvatarIcon(%q).Valid() = false, want true", icon)
		}
	}

	invalid := []AvatarIcon{
		"",
		"unknown",
		"bottts-neutral:",
		"unknown-style:nova",
		"bottts-neutral:bad seed",
		"bottts-neutral:bad/seed",
		"bottts-neutral:bad:seed",
		AvatarIcon("bottts-neutral:" + strings.Repeat("a", 49)),
	}
	for _, icon := range invalid {
		if icon.Valid() {
			t.Errorf("AvatarIcon(%q).Valid() = true, want false", icon)
		}
	}
}

func TestBotDiceBearAvatarRoundTrip(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	created, err := st.CreateBot(ctx, CreateBotInput{
		Name:        "Avatar Bot",
		Role:        RoleSpoke,
		AvatarIcon:  "bottts-neutral:nova",
		AvatarColor: ColorEmerald,
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if created.AvatarIcon != "bottts-neutral:nova" {
		t.Fatalf("created.AvatarIcon = %q, want bottts-neutral:nova", created.AvatarIcon)
	}

	nextIcon := AvatarIcon("glass:aurora-2")
	updated, err := st.UpdateBot(ctx, created.ID, UpdateBotInput{AvatarIcon: &nextIcon})
	if err != nil {
		t.Fatalf("UpdateBot(valid): %v", err)
	}
	if updated.AvatarIcon != nextIcon {
		t.Fatalf("updated.AvatarIcon = %q, want %q", updated.AvatarIcon, nextIcon)
	}

	for _, tc := range []struct {
		icon  AvatarIcon
		color AvatarColor
	}{
		{icon: "grok:pebble-calm", color: "orange"},
		{icon: "grok:droplet-happy", color: "pink"},
		{icon: "droplet", color: "violet"},
	} {
		iconCopy := tc.icon
		colorCopy := tc.color
		got, err := st.UpdateBot(ctx, created.ID, UpdateBotInput{AvatarIcon: &iconCopy, AvatarColor: &colorCopy})
		if err != nil {
			t.Fatalf("UpdateBot(%q, %q): %v", tc.icon, tc.color, err)
		}
		if got.AvatarIcon != tc.icon || got.AvatarColor != tc.color {
			t.Fatalf("UpdateBot got (%q, %q), want (%q, %q)", got.AvatarIcon, got.AvatarColor, tc.icon, tc.color)
		}
	}

	badIcon := AvatarIcon("unknown-style:bad")
	if _, err := st.UpdateBot(ctx, created.ID, UpdateBotInput{AvatarIcon: &badIcon}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("UpdateBot(invalid) err = %v, want ErrInvalid", err)
	}
}

package bridge_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/mockllm"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

type botsEnv struct {
	*env
	botsSvc *bots.Service
}

func newBotsEnv(t *testing.T, gate chan struct{}, opts ...bridge.Option) *botsEnv {
	t.Helper()
	llm := mockllm.New(0)
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if gate != nil {
			select {
			case <-gate:
			case <-r.Context().Done():
				return
			}
		}
		llm.ServeHTTP(w, r)
	}))
	t.Cleanup(llmSrv.Close)

	dataDir := t.TempDir()
	store, err := projectstore.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	hub := events.NewHub()
	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		Client:       anthropicclient.New("k", llmSrv.URL, ""),
		MaxTurns:     8,
		Stream:       true,
		MemoryDigest: false,
	})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = orch.Shutdown(ctx)
	})

	svc := project.NewService(store, hub, orch, project.Defaults{
		Models:   config.DefaultModels(),
		MaxDepth: config.DefaultMaxDepth,
		Access:   projectstore.AccessSupervised,
	})

	botsStore, err := bots.OpenStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = botsStore.Close() })

	comp, err := computer.NewLocalWorkspaceBackend(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	botsSvc, err := bots.NewService(bots.ServiceConfig{
		Store:        botsStore,
		Computer:     comp,
		Projects:     svc,
		ProjectStore: store,
		TickInterval: time.Hour,
	})
	if err != nil {
		t.Fatal(err)
	}
	orch.SetSessionExtension(botsSvc)
	if err := botsSvc.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(botsSvc.Stop)

	allOpts := append([]bridge.Option{bridge.WithBots(botsSvc)}, opts...)
	srv := httptest.NewServer(bridge.New(svc, notes, project.NewFiles(store, hub), allOpts...))
	t.Cleanup(srv.Close)

	return &botsEnv{
		env:     &env{url: srv.URL, gate: gate, store: store, dir: dataDir},
		botsSvc: botsSvc,
	}
}

func (e *botsEnv) doAuth(t *testing.T, method, path, token string, body any) (int, http.Header, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.url+path, rdr)
	if err != nil {
		t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, resp.Header, out
}

func TestBotsOverviewBootstrapCRUDAndSettings(t *testing.T) {
	e := newBotsEnv(t, nil)

	var ov bots.BotsOverview
	e.into(t, "GET", "/v1/bots", nil, http.StatusOK, &ov)
	if ov.HostProjectID != bots.HostProjectID {
		t.Fatalf("host_project_id = %q, want %q", ov.HostProjectID, bots.HostProjectID)
	}
	if len(ov.Bots) != 0 {
		t.Fatalf("initial bots = %d, want 0", len(ov.Bots))
	}
	if len(ov.Templates) == 0 {
		t.Fatalf("expected non-empty starter templates")
	}

	// Idempotent bootstrap creates default Hub bot.
	var boot1, boot2 bots.BotsOverview
	e.into(t, "POST", "/v1/bots/bootstrap", nil, http.StatusOK, &boot1)
	if len(boot1.Bots) != 1 || boot1.Bots[0].Role != bots.RoleHub {
		t.Fatalf("bootstrap = %+v", boot1.Bots)
	}
	e.into(t, "POST", "/v1/bots/bootstrap", nil, http.StatusOK, &boot2)
	if len(boot2.Bots) != 1 || boot2.Bots[0].ID != boot1.Bots[0].ID {
		t.Fatalf("second bootstrap was not idempotent: %+v", boot2.Bots)
	}

	// Hidden __bots__ project must remain excluded from GET /v1/projects.
	var projList struct {
		Projects []struct{ ID string } `json:"projects"`
	}
	e.into(t, "GET", "/v1/projects", nil, http.StatusOK, &projList)
	for _, p := range projList.Projects {
		if p.ID == bots.HostProjectID {
			t.Fatalf("__bots__ leaked into GET /v1/projects")
		}
	}

	// Update settings and validate bad timezone.
	var settingsResp struct {
		Settings bots.BotsSettings `json:"settings"`
	}
	e.into(t, "PATCH", "/v1/bots/settings", map[string]any{
		"timezone":           "America/New_York",
		"delegation_enabled": false,
	}, http.StatusOK, &settingsResp)
	if settingsResp.Settings.Timezone != "America/New_York" || settingsResp.Settings.DelegationEnabled {
		t.Fatalf("settings = %+v", settingsResp.Settings)
	}
	e.wantError(t, "PATCH", "/v1/bots/settings", map[string]any{"timezone": "Not/A_Real_Zone"}, http.StatusBadRequest, "invalid_request")

	// Create spoke bot + validation error.
	e.wantError(t, "POST", "/v1/bots", map[string]any{"name": ""}, http.StatusBadRequest, "invalid_request")
	var created struct {
		Bot bots.Bot `json:"bot"`
	}
	e.into(t, "POST", "/v1/bots", map[string]any{
		"name":    "QA Spoke",
		"role":    "spoke",
		"charter": "Runs QA sweeps",
	}, http.StatusCreated, &created)
	if created.Bot.ID == "" || created.Bot.Name != "QA Spoke" || created.Bot.SessionID == "" {
		t.Fatalf("created bot = %+v", created.Bot)
	}

	// Get detail + 404 on missing bot.
	var detail bots.BotDetail
	e.into(t, "GET", "/v1/bots/"+created.Bot.ID, nil, http.StatusOK, &detail)
	if detail.Bot.ID != created.Bot.ID || detail.Routines == nil || detail.Handoffs == nil || detail.LibraryRecent == nil {
		t.Fatalf("detail = %+v", detail)
	}
	e.wantError(t, "GET", "/v1/bots/bot_does_not_exist", nil, http.StatusNotFound, "not_found")

	// Patch bot.
	var updated struct {
		Bot bots.Bot `json:"bot"`
	}
	e.into(t, "PATCH", "/v1/bots/"+created.Bot.ID, map[string]any{
		"name":    "QA Spoke v2",
		"charter": "Updated charter",
	}, http.StatusOK, &updated)
	if updated.Bot.Name != "QA Spoke v2" || updated.Bot.Charter != "Updated charter" {
		t.Fatalf("updated bot = %+v", updated.Bot)
	}

	// Delete bot.
	e.into(t, "DELETE", "/v1/bots/"+created.Bot.ID, nil, http.StatusNoContent, nil)
	e.wantError(t, "GET", "/v1/bots/"+created.Bot.ID, nil, http.StatusNotFound, "not_found")
}

func TestBotsDeleteWhileRunningReturns409AndStopWorks(t *testing.T) {
	gate := make(chan struct{})
	e := newBotsEnv(t, gate)

	var created struct {
		Bot bots.Bot `json:"bot"`
	}
	e.into(t, "POST", "/v1/bots", map[string]any{"name": "Busy Bot"}, http.StatusCreated, &created)
	botID := created.Bot.ID

	var msgRes bots.SendBotMessageResult
	e.into(t, "POST", "/v1/bots/"+botID+"/messages", map[string]any{
		"text": "hello busy bot",
	}, http.StatusAccepted, &msgRes)
	if msgRes.Message == nil {
		t.Fatalf("expected message in 202 response, got %+v", msgRes)
	}

	var working bool
	var lastState bots.BotState
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var d bots.BotDetail
		e.into(t, "GET", "/v1/bots/"+botID, nil, http.StatusOK, &d)
		lastState = d.Bot.State
		if d.Bot.State == bots.StateWorking {
			working = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !working {
		t.Fatalf("bot %s did not enter working state before deadline (last state=%q)", botID, lastState)
	}

	// Deleting a working bot returns 409 bot_running.
	e.wantError(t, "DELETE", "/v1/bots/"+botID, nil, http.StatusConflict, "bot_running")

	// Stop cancels the running turn.
	var stopped struct {
		Bot bots.Bot `json:"bot"`
	}
	e.into(t, "POST", "/v1/bots/"+botID+"/stop", nil, http.StatusOK, &stopped)
	close(gate)

	var settled bool
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var d bots.BotDetail
		e.into(t, "GET", "/v1/bots/"+botID, nil, http.StatusOK, &d)
		lastState = d.Bot.State
		if d.Bot.State != bots.StateWorking && d.Bot.State != bots.StateWaiting {
			settled = true
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !settled {
		t.Fatalf("bot %s did not settle after stop before deadline (last state=%q)", botID, lastState)
	}

	e.into(t, "DELETE", "/v1/bots/"+botID, nil, http.StatusNoContent, nil)
}

func TestBotsThreadRoutinesLibrarySkillsHandoffsAndComputer(t *testing.T) {
	e := newBotsEnv(t, nil)

	var created struct {
		Bot bots.Bot `json:"bot"`
	}
	e.into(t, "POST", "/v1/bots", map[string]any{"name": "Ops Bot"}, http.StatusCreated, &created)
	botID := created.Bot.ID

	// Send message and read thread.
	e.into(t, "POST", "/v1/bots/"+botID+"/messages", map[string]any{"text": "summarize status"}, http.StatusAccepted, nil)
	var gotReply bool
	var lastMsgCount int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var thread bots.BotThread
		e.into(t, "GET", "/v1/bots/"+botID+"/thread", nil, http.StatusOK, &thread)
		lastMsgCount = len(thread.Messages)
		if len(thread.Messages) >= 2 {
			if thread.HostProjectID != bots.HostProjectID || thread.SessionID != created.Bot.SessionID {
				t.Fatalf("unexpected thread host/session: %+v", thread)
			}
			gotReply = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !gotReply {
		t.Fatalf("bot %s thread did not receive assistant reply before deadline (messages=%d)", botID, lastMsgCount)
	}

	// Routines CRUD + validation + remote edit restriction.
	e.wantError(t, "POST", "/v1/bots/"+botID+"/routines", map[string]any{
		"name":         "Too Fast",
		"instruction":  "ping",
		"trigger_kind": "cron",
		"cron_expr":    "* * * * *",
	}, http.StatusBadRequest, "invalid_request")

	var createdRoutine bots.RoutineWithSecret
	e.into(t, "POST", "/v1/bots/"+botID+"/routines", map[string]any{
		"name":         "Morning Brief",
		"instruction":  "Summarize overnight updates.",
		"trigger_kind": "cron",
		"cron_expr":    "0 9 * * 1-5",
	}, http.StatusCreated, &createdRoutine)
	rid := createdRoutine.Routine.ID
	if rid == "" || createdRoutine.WebhookSecret != "" {
		t.Fatalf("cron routine = %+v", createdRoutine)
	}

	var listRoutines struct {
		Routines []bots.BotRoutine `json:"routines"`
	}
	e.into(t, "GET", "/v1/bots/"+botID+"/routines", nil, http.StatusOK, &listRoutines)
	if len(listRoutines.Routines) != 1 || listRoutines.Routines[0].ID != rid {
		t.Fatalf("list routines = %+v", listRoutines)
	}

	// Local PATCH may update instruction and enabled.
	var patchedRoutine struct {
		Routine bots.BotRoutine `json:"routine"`
	}
	e.into(t, "PATCH", "/v1/bots/"+botID+"/routines/"+rid, map[string]any{
		"instruction": "Updated morning brief.",
		"enabled":     false,
	}, http.StatusOK, &patchedRoutine)
	if patchedRoutine.Routine.Enabled || patchedRoutine.Routine.Instruction != "Updated morning brief." {
		t.Fatalf("patched routine = %+v", patchedRoutine.Routine)
	}

	// Non-local (tunnel) PATCH may toggle enabled only; editing instruction is 403 forbidden.
	reqBad, _ := http.NewRequest("PATCH", e.url+"/v1/bots/"+botID+"/routines/"+rid, strings.NewReader(`{"instruction":"hijack"}`))
	reqBad.Host = "phone-tunnel.trycloudflare.com"
	reqBad.Header.Set("Content-Type", "application/json")
	respBad, err := http.DefaultClient.Do(reqBad)
	if err != nil {
		t.Fatal(err)
	}
	respBad.Body.Close()
	if respBad.StatusCode != http.StatusForbidden {
		t.Fatalf("remote routine instruction edit = %d, want 403", respBad.StatusCode)
	}

	reqOK, _ := http.NewRequest("PATCH", e.url+"/v1/bots/"+botID+"/routines/"+rid, strings.NewReader(`{"enabled":true}`))
	reqOK.Host = "phone-tunnel.trycloudflare.com"
	reqOK.Header.Set("Content-Type", "application/json")
	respOK, err := http.DefaultClient.Do(reqOK)
	if err != nil {
		t.Fatal(err)
	}
	respOK.Body.Close()
	if respOK.StatusCode != http.StatusOK {
		t.Fatalf("remote routine enabled toggle = %d, want 200", respOK.StatusCode)
	}

	// Test routine + list runs.
	var testRun struct {
		Run bots.BotRoutineRun `json:"run"`
	}
	e.into(t, "POST", "/v1/bots/"+botID+"/routines/"+rid+"/test", nil, http.StatusAccepted, &testRun)
	if testRun.Run.ID == "" || testRun.Run.TriggerSource != bots.SourceManualTest {
		t.Fatalf("test run = %+v", testRun.Run)
	}
	var runsResp struct {
		Runs []bots.BotRoutineRun `json:"runs"`
	}
	e.into(t, "GET", "/v1/bots/"+botID+"/routines/"+rid+"/runs", nil, http.StatusOK, &runsResp)
	if len(runsResp.Runs) == 0 {
		t.Fatalf("expected at least 1 routine run")
	}

	// Wait for the dispatched manual test run to settle before deleting the routine.
	var runSettled bool
	var lastRunStatus bots.RoutineRunStatus
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var cur struct {
			Runs []bots.BotRoutineRun `json:"runs"`
		}
		e.into(t, "GET", "/v1/bots/"+botID+"/routines/"+rid+"/runs", nil, http.StatusOK, &cur)
		if len(cur.Runs) > 0 {
			lastRunStatus = cur.Runs[0].Status
			if cur.Runs[0].Status != bots.RunRunning {
				runSettled = true
				break
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !runSettled {
		t.Fatalf("manual test run for routine %s did not settle before deadline (last status=%q)", rid, lastRunStatus)
	}
	e.into(t, "DELETE", "/v1/bots/"+botID+"/routines/"+rid, nil, http.StatusNoContent, nil)

	// Library CRUD + filtering + invalid query param.
	var createdItem struct {
		Item bots.BotLibraryItem `json:"item"`
	}
	e.into(t, "POST", "/v1/bots/"+botID+"/library", map[string]any{
		"kind":        "file",
		"title":       "QA Report",
		"path_or_url": "bots/ops-bot/qa.md",
		"mime_type":   "text/markdown",
	}, http.StatusCreated, &createdItem)
	lid := createdItem.Item.ID
	if lid == "" {
		t.Fatalf("expected library item id")
	}

	var libList struct {
		Items []bots.BotLibraryItem `json:"items"`
	}
	e.into(t, "GET", "/v1/bots/"+botID+"/library?kind=file&pinned=false&q=QA", nil, http.StatusOK, &libList)
	if len(libList.Items) != 1 || libList.Items[0].ID != lid {
		t.Fatalf("library filter = %+v", libList.Items)
	}
	e.wantError(t, "GET", "/v1/bots/"+botID+"/library?kind=bogus", nil, http.StatusBadRequest, "invalid_request")
	e.wantError(t, "GET", "/v1/bots/"+botID+"/library?pinned=maybe", nil, http.StatusBadRequest, "invalid_request")

	var patchedItem struct {
		Item bots.BotLibraryItem `json:"item"`
	}
	e.into(t, "PATCH", "/v1/bots/"+botID+"/library/"+lid, map[string]any{
		"pinned": true,
		"title":  "Pinned QA Report",
	}, http.StatusOK, &patchedItem)
	if !patchedItem.Item.Pinned || patchedItem.Item.Title != "Pinned QA Report" {
		t.Fatalf("patched library item = %+v", patchedItem.Item)
	}
	e.into(t, "DELETE", "/v1/bots/"+botID+"/library/"+lid, nil, http.StatusNoContent, nil)

	// Handoffs list.
	var handoffsResp struct {
		Handoffs []bots.BotHandoff `json:"handoffs"`
	}
	e.into(t, "GET", "/v1/bots/"+botID+"/handoffs", nil, http.StatusOK, &handoffsResp)
	if handoffsResp.Handoffs == nil {
		t.Fatalf("expected non-nil handoffs slice")
	}

	// Skills CRUD.
	var createdSkill struct {
		Skill bots.BotSkill `json:"skill"`
	}
	e.into(t, "POST", "/v1/bot-skills", map[string]any{
		"name":            "Release Check",
		"description":     "Verify release checklist",
		"instructions_md": "1. Run tests\n2. Draft notes",
	}, http.StatusCreated, &createdSkill)
	sid := createdSkill.Skill.ID

	var listSkills struct {
		Skills []bots.BotSkill `json:"skills"`
	}
	e.into(t, "GET", "/v1/bot-skills", nil, http.StatusOK, &listSkills)
	if len(listSkills.Skills) != 1 || listSkills.Skills[0].ID != sid {
		t.Fatalf("skills = %+v", listSkills.Skills)
	}

	var updatedSkill struct {
		Skill bots.BotSkill `json:"skill"`
	}
	e.into(t, "PATCH", "/v1/bot-skills/"+sid, map[string]any{
		"description":       "Updated release checklist",
		"requires_approval": true,
	}, http.StatusOK, &updatedSkill)
	if !updatedSkill.Skill.RequiresApproval || updatedSkill.Skill.Description != "Updated release checklist" {
		t.Fatalf("updated skill = %+v", updatedSkill.Skill)
	}
	e.into(t, "DELETE", "/v1/bot-skills/"+sid, nil, http.StatusNoContent, nil)

	// Computer endpoints.
	var compResp struct {
		Computer bots.ComputerStatus `json:"computer"`
	}
	e.into(t, "GET", "/v1/bots/computer", nil, http.StatusOK, &compResp)
	if compResp.Computer.BackendKind != computer.KindLocalWorkspace || compResp.Computer.HostProjectID != bots.HostProjectID {
		t.Fatalf("computer status = %+v", compResp.Computer)
	}
	e.into(t, "POST", "/v1/bots/computer/wake", nil, http.StatusOK, &compResp)
	e.into(t, "POST", "/v1/bots/computer/reset-temp", nil, http.StatusOK, &compResp)
}

func TestBotsWebhookAuthRotationAndRateLimit(t *testing.T) {
	e := newBotsEnv(t, nil, bridge.WithAPIToken(testToken))

	// /v1/bots requires the bridge API token.
	if status, _, _ := e.doAuth(t, "GET", "/v1/bots", "", nil); status != http.StatusUnauthorized {
		t.Fatalf("GET /v1/bots without token = %d, want 401", status)
	}
	if status, _, body := e.doAuth(t, "GET", "/v1/bots", testToken, nil); status != http.StatusOK {
		t.Fatalf("GET /v1/bots with token = %d: %s", status, body)
	}

	// Create bot + webhook routine using the bridge API token.
	status, _, raw := e.doAuth(t, "POST", "/v1/bots", testToken, map[string]any{"name": "Hook Bot"})
	if status != http.StatusCreated {
		t.Fatalf("create bot = %d: %s", status, raw)
	}
	var createdBot struct {
		Bot bots.Bot `json:"bot"`
	}
	if err := json.Unmarshal(raw, &createdBot); err != nil {
		t.Fatal(err)
	}
	botID := createdBot.Bot.ID

	status, _, raw = e.doAuth(t, "POST", "/v1/bots/"+botID+"/routines", testToken, map[string]any{
		"name":         "GitHub Hook",
		"instruction":  "Inspect incoming webhook payload.",
		"trigger_kind": "webhook",
	})
	if status != http.StatusCreated {
		t.Fatalf("create webhook routine = %d: %s", status, raw)
	}
	var createdRoutine bots.RoutineWithSecret
	if err := json.Unmarshal(raw, &createdRoutine); err != nil {
		t.Fatal(err)
	}
	rid := createdRoutine.Routine.ID
	secret1 := createdRoutine.WebhookSecret
	if rid == "" || secret1 == "" || !createdRoutine.Routine.HasWebhookSecret {
		t.Fatalf("unexpected webhook routine response: %+v", createdRoutine)
	}

	webhookPath := "/v1/webhooks/routines/" + rid

	// Missing auth -> 401 from webhook handler (not bridge token middleware).
	status, hdr, raw := e.doAuth(t, "POST", webhookPath, "", map[string]any{"event": "push"})
	if status != http.StatusUnauthorized || !strings.Contains(hdr.Get("WWW-Authenticate"), "octo-webhook") {
		t.Fatalf("webhook without auth = %d %v: %s", status, hdr, raw)
	}

	// Bridge API token MUST NOT authorize the webhook!
	status, _, raw = e.doAuth(t, "POST", webhookPath, testToken, map[string]any{"event": "push"})
	if status != http.StatusUnauthorized {
		t.Fatalf("webhook with bridge token = %d, want 401: %s", status, raw)
	}

	// Routine webhook secret authorizes WITHOUT bridge API token.
	status, _, raw = e.doAuth(t, "POST", webhookPath, secret1, map[string]any{"event": "push", "ref": "main"})
	if status != http.StatusAccepted {
		t.Fatalf("webhook with secret1 = %d, want 202: %s", status, raw)
	}
	var runResp struct {
		Run bots.BotRoutineRun `json:"run"`
	}
	if err := json.Unmarshal(raw, &runResp); err != nil {
		t.Fatal(err)
	}
	if runResp.Run.ID == "" || runResp.Run.TriggerSource != bots.SourceWebhook {
		t.Fatalf("unexpected webhook run: %+v", runResp.Run)
	}

	// Rotate webhook secret: old secret rejected, new secret accepted.
	status, _, raw = e.doAuth(t, "POST", "/v1/bots/"+botID+"/routines/"+rid+"/rotate-webhook", testToken, nil)
	if status != http.StatusOK {
		t.Fatalf("rotate webhook = %d: %s", status, raw)
	}
	var rotated bots.RoutineWithSecret
	if err := json.Unmarshal(raw, &rotated); err != nil {
		t.Fatal(err)
	}
	secret2 := rotated.WebhookSecret
	if secret2 == "" || secret2 == secret1 {
		t.Fatalf("rotate did not generate a fresh secret")
	}

	if status, _, _ := e.doAuth(t, "POST", webhookPath, secret1, nil); status != http.StatusUnauthorized {
		t.Fatalf("old secret after rotation = %d, want 401", status)
	}
	if status, _, raw := e.doAuth(t, "POST", webhookPath, secret2, map[string]any{"event": "tag"}); status != http.StatusAccepted {
		t.Fatalf("new secret after rotation = %d: %s", status, raw)
	}

	// Enforce per-routine hourly rate limit -> 429 rate_limited.
	status, _, raw = e.doAuth(t, "PATCH", "/v1/bots/settings", testToken, map[string]any{
		"per_routine_hourly_limit": 2,
	})
	if status != http.StatusOK {
		t.Fatalf("update limit = %d: %s", status, raw)
	}
	status, _, raw = e.doAuth(t, "POST", webhookPath, secret2, map[string]any{"event": "overflow"})
	if status != http.StatusTooManyRequests {
		t.Fatalf("rate-limited webhook = %d, want 429: %s", status, raw)
	}
	var errResp struct {
		Error struct{ Code string } `json:"error"`
	}
	if err := json.Unmarshal(raw, &errResp); err != nil || errResp.Error.Code != "rate_limited" {
		t.Fatalf("rate-limited body = %s", raw)
	}

	// Unknown routine -> the same 401 and body as a wrong secret, so routine ids cannot be probed (F11).
	status, _, rawWrong := e.doAuth(t, "POST", webhookPath, "wrong-secret", nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("wrong webhook secret = %d, want 401: %s", status, rawWrong)
	}
	status, _, raw = e.doAuth(t, "POST", "/v1/webhooks/routines/rtn_missing", secret2, nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("missing webhook routine = %d, want 401: %s", status, raw)
	}
	if string(raw) != string(rawWrong) {
		t.Fatalf("missing routine body %s differs from wrong secret body %s", raw, rawWrong)
	}
}

func TestBotsSSEEventsHeartbeatAndTokenQueryAuth(t *testing.T) {
	e := newBotsEnv(t, nil, bridge.WithAPIToken(testToken), bridge.WithPingInterval(30*time.Millisecond))

	// Missing or wrong ?token= rejected with 401.
	if status, _, _ := e.doAuth(t, "GET", "/v1/bots/events", "", nil); status != http.StatusUnauthorized {
		t.Fatalf("SSE without token = %d, want 401", status)
	}
	if status, _, _ := e.doAuth(t, "GET", "/v1/bots/events?token=wrong", "", nil); status != http.StatusUnauthorized {
		t.Fatalf("SSE with wrong query token = %d, want 401", status)
	}

	// Connect with ?token=<testToken> like browser EventSource.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.url+"/v1/bots/events?token="+testToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q", ct)
	}

	evs := make(chan sseEvent, 64)
	firstLineCh := make(chan string, 1)
	go func() {
		defer close(evs)
		sc := bufio.NewScanner(resp.Body)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		var cur sseEvent
		first := true
		for sc.Scan() {
			line := sc.Text()
			if first {
				firstLineCh <- line
				first = false
			}
			switch {
			case strings.HasPrefix(line, "id: "):
				cur.ID = line[4:]
			case strings.HasPrefix(line, "event: "):
				cur.Type = line[7:]
			case strings.HasPrefix(line, "data: "):
				_ = json.Unmarshal([]byte(line[6:]), &cur.Data)
			case line == "":
				if cur.Type != "" {
					evs <- cur
				}
				cur = sseEvent{}
			}
		}
	}()

	select {
	case line := <-firstLineCh:
		if line != "retry: 1000" {
			t.Fatalf("first SSE line = %q, want %q", line, "retry: 1000")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for SSE handshake")
	}

	// Trigger domain events while subscribed.
	status, _, raw := e.doAuth(t, "POST", "/v1/bots", testToken, map[string]any{"name": "Stream Bot"})
	if status != http.StatusCreated {
		t.Fatalf("create bot = %d: %s", status, raw)
	}
	status, _, raw = e.doAuth(t, "PATCH", "/v1/bots/settings", testToken, map[string]any{"timezone": "UTC"})
	if status != http.StatusOK {
		t.Fatalf("patch settings = %d: %s", status, raw)
	}

	var sawHeartbeat, sawBotUpdated, sawSettingsUpdated bool
	timeout := time.After(5 * time.Second)
	for !(sawHeartbeat && sawBotUpdated && sawSettingsUpdated) {
		select {
		case ev, ok := <-evs:
			if !ok {
				t.Fatalf("SSE stream ended early (heartbeat=%v bot=%v settings=%v)", sawHeartbeat, sawBotUpdated, sawSettingsUpdated)
			}
			switch ev.Type {
			case "heartbeat":
				if ev.ID != "" {
					t.Fatalf("heartbeat must not carry id, got %q", ev.ID)
				}
				sawHeartbeat = true
			case bots.EventBotUpdated:
				if ev.ID == "" || ev.Data["type"] != bots.EventBotUpdated || ev.Data["bot"] == nil {
					t.Fatalf("unexpected bot.updated SSE event: %+v", ev)
				}
				sawBotUpdated = true
			case bots.EventSettingsUpdated:
				if ev.ID == "" || ev.Data["type"] != bots.EventSettingsUpdated || ev.Data["settings"] == nil {
					t.Fatalf("unexpected settings.updated SSE event: %+v", ev)
				}
				sawSettingsUpdated = true
			}
		case <-timeout:
			t.Fatalf("timed out waiting for SSE events (heartbeat=%v bot=%v settings=%v)", sawHeartbeat, sawBotUpdated, sawSettingsUpdated)
		}
	}
}

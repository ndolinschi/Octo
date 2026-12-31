package bridge_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
)

func TestEvidenceRedactionNeverLeaksCanary(t *testing.T) {
	l, err := evidence.Open(evidence.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { evidence.SetGlobal(nil) })
	evidence.SetGlobal(l)
	cmd := "curl -H 'Authorization: Bearer " + evidence.TestCanarySecret + "'"
	evidence.RecordPrivileged(evidence.Actor{ProjectID: "p1"}, "", cmd, false, evidence.TestCanarySecret, "")
	e := newEnvWith(t, nil, nil, bridge.WithEvidenceLog(l), bridge.WithLoopbackBind(true))
	status, body := e.do(t, http.MethodGet, "/v1/evidence?projectId=p1", nil)
	if status != http.StatusOK {
		t.Fatalf("status=%d %s", status, body)
	}
	if strings.Contains(string(body), evidence.TestCanarySecret) {
		t.Fatalf("GET /v1/evidence leaked canary: %s", body)
	}
}

func TestEvidenceEmptyItemsArray(t *testing.T) {
	l, err := evidence.Open(evidence.Options{DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	e := newEnvWith(t, nil, nil, bridge.WithEvidenceLog(l), bridge.WithLoopbackBind(true))
	status, body := e.do(t, http.MethodGet, "/v1/evidence?limit=5", nil)
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	var resp struct {
		Items *[]any `json:"items"`
		Total int    `json:"total"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Items == nil {
		t.Fatal("items must not be null")
	}
}

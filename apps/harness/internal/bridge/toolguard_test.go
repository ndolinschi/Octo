package bridge_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/toolguard"
)

func TestToolGuardBlockedEmptyItemsArray(t *testing.T) {
	st := toolguard.New(16)
	e := newEnvWith(t, nil, nil, bridge.WithToolGuard(st))
	status, body := e.do(t, http.MethodGet, "/v1/tool-guard/blocked?projectId=p1", nil)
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
	if len(*resp.Items) != 0 {
		t.Fatalf("items=%v", *resp.Items)
	}
}

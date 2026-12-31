package evidence

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
)

// genesisHash is the prevHash of the first record in a log file or after rotation.
const genesisHash = "sha256:genesis"

func hashRecord(r Record) string {
	dup := r
	dup.Hash = ""
	dup.PrevHash = ""
	b, _ := json.Marshal(dup)
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func finalizeRecord(in Input, prev string) Record {
	if prev == "" {
		prev = genesisHash
	}
	if in.At.IsZero() {
		in.At = nowUTC()
	}
	rec := Record{
		Timestamp:   in.At.UTC().Format("2006-01-02T15:04:05Z"),
		ProjectID:   in.ProjectID,
		SessionID:   in.SessionID,
		Actor:       in.Actor,
		Action:      in.Action,
		CommandArgv: append([]string(nil), in.CommandArgv...),
		Cwd:         in.Cwd,
		Paths:       append([]string(nil), in.Paths...),
		Decision:    in.Decision,
		Reason:      in.Reason,
		RuleID:      in.RuleID,
		PrevHash:    prev,
	}
	rec.Hash = hashRecord(rec)
	return rec
}

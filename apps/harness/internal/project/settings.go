package project

import (
	"context"
	"encoding/json"

	"github.com/ndolinschi/Octo/apps/harness/internal/projcfg"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
)

// The project's commands (decision 68) live in the project's settings table, not
// in the project row. They are replaced as a whole by a create or patch that
// carries `commands`.

func commandsFromSettings(m map[string]string) []projcfg.Command {
	raw, ok := m[projectstore.SettingCommands]
	if !ok {
		return []projcfg.Command{}
	}
	return projcfg.ParseCommands(raw)
}

func reviewConfigFromSettings(m map[string]string) projcfg.ReviewConfig {
	raw, ok := m[projectstore.SettingReviewConfig]
	if !ok {
		return projcfg.DefaultReview()
	}
	return projcfg.ParseReview(raw)
}

func sessionsSettingsFromSettings(m map[string]string) projectstore.SessionsSettings {
	out := projectstore.DefaultSessionsSettings()
	raw, ok := m[projectstore.SettingSessions]
	if !ok {
		return out
	}
	var s projectstore.SessionsSettings
	if json.Unmarshal([]byte(raw), &s) != nil || s.Validate() != nil {
		return out
	}
	return out.Merge(s)
}

func codeModeFromSettings(m map[string]string) bool {
	raw := m[projectstore.SettingCodeMode]
	return raw == "true" || raw == "1"
}

func loadCommands(ctx context.Context, db *projectstore.DB) []projcfg.Command {
	raw, ok, err := db.Setting(ctx, projectstore.SettingCommands)
	if err != nil || !ok {
		return []projcfg.Command{}
	}
	return projcfg.ParseCommands(raw)
}

// checkCommands validates a commands field (nil: not provided).
func checkCommands(in *[]projcfg.Command) error {
	if in == nil {
		return nil
	}
	if err := projcfg.ValidateCommands(*in); err != nil {
		return invalid("%s", err.Error())
	}
	return nil
}

func loadReviewConfig(ctx context.Context, db *projectstore.DB) projcfg.ReviewConfig {
	raw, ok, err := db.Setting(ctx, projectstore.SettingReviewConfig)
	if err != nil || !ok {
		return projcfg.DefaultReview()
	}
	return projcfg.ParseReview(raw)
}

// checkReview validates a review field (nil: not provided).
func checkReview(in *projcfg.ReviewConfig) error {
	if in == nil {
		return nil
	}
	if err := projcfg.ValidateReview(in); err != nil {
		return invalid("%s", err.Error())
	}
	return nil
}

func saveReview(ctx context.Context, db *projectstore.DB, in *projcfg.ReviewConfig) error {
	if in == nil {
		return nil
	}
	b, err := json.Marshal(*in)
	if err != nil {
		return err
	}
	return db.SetSetting(ctx, projectstore.SettingReviewConfig, string(b))
}

func saveCommands(ctx context.Context, db *projectstore.DB, in *[]projcfg.Command) error {
	if in == nil {
		return nil
	}
	b, err := json.Marshal(*in)
	if err != nil {
		return err
	}
	return db.SetSetting(ctx, projectstore.SettingCommands, string(b))
}

// checkSessionSettings validates a session_settings field (nil: not provided).
func checkSessionSettings(in *projectstore.SessionsSettings) error {
	if in == nil {
		return nil
	}
	if err := in.Validate(); err != nil {
		return invalid("%s", err.Error())
	}
	return nil
}

// saveSessionSettings merges a session_settings patch into the stored setting.
func saveSessionSettings(ctx context.Context, db *projectstore.DB, in *projectstore.SessionsSettings) error {
	if in == nil {
		return nil
	}
	return db.SetSessionsSettings(ctx, db.SessionsSettings(ctx).Merge(*in))
}

func saveCodeMode(ctx context.Context, db *projectstore.DB, in *bool) error {
	if in == nil {
		return nil
	}
	return db.SetCodeMode(ctx, *in)
}

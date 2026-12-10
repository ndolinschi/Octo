package modes

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

type exportedPluginManifest struct {
	APIVersion  string     `json:"apiVersion"`
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Version     string     `json:"version"`
	Description string     `json:"description,omitempty"`
	Permissions []string   `json:"permissions"`
	Modes       []ModeSpec `json:"modes"`
}

// ExportZip packages spec as a valid octo.plugin/v1 .zip archive containing
// plugin.json with modes: [spec] that installs cleanly via POST /v1/extensions/install.
func ExportZip(spec ModeSpec) (zipBytes []byte, filename string, err error) {
	if err := ValidateSpec(spec); err != nil {
		return nil, "", err
	}
	pluginID := exportedPluginID(spec.ID)
	manifest := exportedPluginManifest{
		APIVersion:  "octo.plugin/v1",
		ID:          pluginID,
		Name:        spec.Name,
		Version:     "1.0.0",
		Description: spec.Description,
		Permissions: []string{},
		Modes:       []ModeSpec{spec.Clone()},
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return nil, "", fmt.Errorf("modes: marshal plugin manifest: %w", err)
	}
	raw = append(raw, '\n')

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	hdr := &zip.FileHeader{
		Name:   "plugin.json",
		Method: zip.Deflate,
	}
	hdr.SetMode(0o644)
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		return nil, "", err
	}
	if _, err := w.Write(raw); err != nil {
		return nil, "", err
	}
	if err := zw.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), spec.ID + ".octo-plugin.zip", nil
}

func exportedPluginID(modID string) string {
	// Ensure the resulting ID conforms to extensions.pluginIDPattern
	// (lowercase ^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$, no "..", "._", or trailing "._-").
	clean := strings.ReplaceAll(modID, "..", "-")
	clean = strings.ReplaceAll(clean, "._", "-")
	clean = strings.TrimRight(clean, "._-")
	if clean == "" {
		clean = "custom"
	}
	id := "local.mod." + clean
	if len(id) > 64 {
		id = strings.TrimRight(id[:64], "._-")
	}
	if len(id) < 3 {
		id = "local.mod.custom"
	}
	return id
}

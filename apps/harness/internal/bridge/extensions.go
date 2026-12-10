package bridge

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"strconv"
	"strings"

	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func (s *Server) extensionRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/extensions", s.listExtensions)
	mux.HandleFunc("POST /v1/extensions/install", s.installExtension)
	mux.HandleFunc("GET /v1/extensions/events", s.extensionEvents)
	mux.HandleFunc("GET /v1/extensions/{id}", s.getExtension)
	mux.HandleFunc("POST /v1/extensions/{id}/enable", s.enableExtension)
	mux.HandleFunc("POST /v1/extensions/{id}/disable", s.disableExtension)
	mux.HandleFunc("POST /v1/extensions/{id}/error", s.reportExtensionError)
	mux.HandleFunc("DELETE /v1/extensions/{id}", s.uninstallExtension)
	mux.HandleFunc("GET /v1/extensions/{id}/config", s.getExtensionConfig)
	mux.HandleFunc("PUT /v1/extensions/{id}/config", s.setExtensionConfig)
	mux.HandleFunc("GET /v1/extensions/{id}/assets/{path...}", s.getExtensionAsset)
	mux.HandleFunc("POST /v1/extensions/{id}/rpc/{method}", s.callExtensionRPC)
	mux.HandleFunc("POST /v1/extensions/{id}/events", s.emitExtensionEvent)
}

func (s *Server) listExtensions(w http.ResponseWriter, _ *http.Request) {
	list := []extensions.Record{}
	if s.extMgr != nil {
		if items := s.extMgr.List(); items != nil {
			list = items
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"extensions": list})
}

func (s *Server) getExtension(w http.ResponseWriter, r *http.Request) {
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	rec, err := s.extMgr.Get(r.PathValue("id"))
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"extension": rec})
}

func (s *Server) installExtension(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusServiceUnavailable, usererr.ExtensionDisabled("extension manager unavailable"))
		return
	}
	enable := false
	if rawEnable := strings.TrimSpace(r.URL.Query().Get("enable")); rawEnable != "" {
		parsed, err := strconv.ParseBool(rawEnable)
		if err != nil {
			writeProblem(w, http.StatusBadRequest, usererr.ExtensionConfigInvalid("invalid enable query parameter"))
			return
		}
		enable = parsed
	}
	zipBytes, ok := readZipUpload(w, r)
	if !ok {
		return
	}
	rec, err := s.extMgr.InstallZip(r.Context(), zipBytes, enable)
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"extension": rec})
}

func readZipUpload(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	if mt, params, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err == nil && mt == "multipart/form-data" {
		body := http.MaxBytesReader(w, r.Body, extensions.MaxZipSize+uploadSlack)
		mr := multipart.NewReader(body, params["boundary"])
		for {
			part, err := mr.NextPart()
			if err != nil {
				var tooBig *http.MaxBytesError
				if errors.As(err, &tooBig) {
					writeProblem(w, http.StatusRequestEntityTooLarge, usererr.ExtensionZipTooLarge("archive exceeds size limit"))
					return nil, false
				}
				writeProblem(w, http.StatusBadRequest, usererr.ExtensionZipInvalid("multipart body without a file part"))
				return nil, false
			}
			if part.FormName() != "file" {
				_ = part.Close()
				continue
			}
			data, err := io.ReadAll(io.LimitReader(part, extensions.MaxZipSize+1))
			_ = part.Close()
			if err != nil {
				var tooBig *http.MaxBytesError
				if errors.As(err, &tooBig) {
					writeProblem(w, http.StatusRequestEntityTooLarge, usererr.ExtensionZipTooLarge("archive exceeds size limit"))
					return nil, false
				}
				writeProblem(w, http.StatusBadRequest, usererr.ExtensionZipInvalid(err.Error()))
				return nil, false
			}
			if int64(len(data)) > extensions.MaxZipSize {
				writeProblem(w, http.StatusRequestEntityTooLarge, usererr.ExtensionZipTooLarge("archive exceeds 25 MiB limit"))
				return nil, false
			}
			return data, true
		}
	}

	body := http.MaxBytesReader(w, r.Body, extensions.MaxZipSize)
	data, err := io.ReadAll(body)
	if err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeProblem(w, http.StatusRequestEntityTooLarge, usererr.ExtensionZipTooLarge("archive exceeds 25 MiB limit"))
			return nil, false
		}
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionZipInvalid(err.Error()))
		return nil, false
	}
	return data, true
}

func (s *Server) enableExtension(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	rec, err := s.extMgr.Enable(r.Context(), r.PathValue("id"))
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"extension": rec})
}

func (s *Server) disableExtension(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	rec, err := s.extMgr.Disable(r.Context(), r.PathValue("id"))
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"extension": rec})
}

func (s *Server) reportExtensionError(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	var in struct {
		Error            string   `json:"error"`
		ValidationErrors []string `json:"validationErrors"`
	}
	if !decode(w, r, &in) {
		return
	}
	errMsg := strings.TrimSpace(in.Error)
	if errMsg == "" && len(in.ValidationErrors) > 0 {
		errMsg = strings.Join(in.ValidationErrors, "; ")
	}
	if errMsg == "" {
		writeProblem(w, http.StatusBadRequest, usererr.Generic("invalid_request", "error or validationErrors is required"))
		return
	}
	rec, err := s.extMgr.RecordFrontendError(r.Context(), r.PathValue("id"), errMsg, in.ValidationErrors)
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"extension": rec})
}

func (s *Server) uninstallExtension(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	id := r.PathValue("id")
	if err := s.extMgr.Uninstall(r.Context(), id); err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (s *Server) getExtensionConfig(w http.ResponseWriter, r *http.Request) {
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	cfg, schema, err := s.extMgr.GetConfig(r.PathValue("id"))
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	if cfg == nil {
		cfg = map[string]any{}
	}
	out := map[string]any{"config": cfg}
	if len(schema) > 0 {
		out["schema"] = json.RawMessage(schema)
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) setExtensionConfig(w http.ResponseWriter, r *http.Request) {
	if !s.loopbackGuard(w, r, "extensions") {
		return
	}
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		if writeMaxBytesErr(w, err) {
			return
		}
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionConfigInvalid(err.Error()))
		return
	}
	cfg, ok := parseConfigPayload(body)
	if !ok {
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionConfigInvalid("config body must be a JSON object"))
		return
	}
	rec, err := s.extMgr.SetConfig(r.Context(), r.PathValue("id"), cfg)
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"extension": rec, "config": rec.Config})
}

func parseConfigPayload(body []byte) (map[string]any, bool) {
	var raw map[string]json.RawMessage
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := dec.Decode(&raw); err != nil || raw == nil || dec.More() {
		return nil, false
	}
	if cfgRaw, hasWrapper := raw["config"]; hasWrapper && len(raw) == 1 {
		var cfg map[string]any
		if err := json.Unmarshal(cfgRaw, &cfg); err != nil || cfg == nil {
			return nil, false
		}
		return cfg, true
	}
	var cfg map[string]any
	if err := json.Unmarshal(body, &cfg); err != nil || cfg == nil {
		return nil, false
	}
	return cfg, true
}

func (s *Server) getExtensionAsset(w http.ResponseWriter, r *http.Request) {
	if s.extMgr == nil {
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound("extension manager unavailable"))
		return
	}
	f, ct, err := s.extMgr.OpenAsset(r.PathValue("id"), r.PathValue("path"))
	if err != nil {
		writeExtensionsErr(w, err, false)
		return
	}
	defer func() { _ = f.Close() }()

	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if fi, err := f.Stat(); err == nil {
		w.Header().Set("Content-Length", strconv.FormatInt(fi.Size(), 10))
	}
	_, _ = io.Copy(w, f)
}

func writeExtensionsErr(w http.ResponseWriter, err error, isRPC bool) {
	switch {
	case errors.Is(err, extensions.ErrZipTooLarge):
		writeProblem(w, http.StatusRequestEntityTooLarge, usererr.ExtensionZipTooLarge(err.Error()))
	case errors.Is(err, extensions.ErrZipInvalid):
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionZipInvalid(err.Error()))
	case errors.Is(err, extensions.ErrZipPathTraversal):
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionZipPathTraversal(err.Error()))
	case errors.Is(err, extensions.ErrZipBomb):
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionZipBomb(err.Error()))
	case errors.Is(err, extensions.ErrManifestInvalid):
		writeProblem(w, http.StatusBadRequest, usererr.ExtensionManifestInvalid(err.Error()))
	case errors.Is(err, extensions.ErrLegacyConflict):
		writeProblem(w, http.StatusConflict, usererr.ExtensionLegacyConflict(err.Error()))
	case errors.Is(err, extensions.ErrPermissionDenied):
		writeProblem(w, http.StatusForbidden, usererr.ExtensionPermissionDenied(err.Error()))
	case errors.Is(err, extensions.ErrNotFound):
		writeProblem(w, http.StatusNotFound, usererr.ExtensionNotFound(err.Error()))
	case errors.Is(err, extensions.ErrWorkerFailed):
		if strings.Contains(err.Error(), "not active") {
			writeProblem(w, http.StatusConflict, usererr.ExtensionDisabled(err.Error()))
			return
		}
		if isRPC {
			writeProblem(w, http.StatusBadGateway, usererr.ExtensionRPCFailed(err.Error()))
			return
		}
		writeProblem(w, http.StatusBadGateway, usererr.ExtensionWorkerFailed(err.Error()))
	default:
		if isRPC {
			writeProblem(w, http.StatusBadGateway, usererr.ExtensionRPCFailed(err.Error()))
			return
		}
		writeErr(w, err)
	}
}

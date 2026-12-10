// Package extensions implements .zip-installable plugin validation, hardened
// extraction, persisted state, isolated worker processes, and lifecycle
// management.
package extensions

import "errors"

// Sentinel errors exported for structured mapping in bridge and usererr.
var (
	ErrZipTooLarge      = errors.New("extensions: zip archive exceeds size or entry limits")
	ErrZipInvalid       = errors.New("extensions: invalid zip archive")
	ErrZipPathTraversal = errors.New("extensions: unsafe path traversal in zip archive")
	ErrZipBomb          = errors.New("extensions: suspicious compression ratio (zip bomb)")
	ErrManifestInvalid  = errors.New("extensions: invalid plugin manifest")
	ErrLegacyConflict   = errors.New("extensions: plugin id conflicts with legacy plugin")
	ErrPermissionDenied = errors.New("extensions: permission denied")
	ErrNotFound         = errors.New("extensions: plugin or asset not found")
	ErrWorkerFailed     = errors.New("extensions: plugin backend worker failed")
)

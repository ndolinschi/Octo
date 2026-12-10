package usererr

// Extension error codes sent by /v1/extensions routes and extension middleware.
const (
	CodeExtensionZipTooLarge       = "extension_zip_too_large"
	CodeExtensionZipInvalid        = "extension_zip_invalid"
	CodeExtensionPathTraversal     = "extension_path_traversal"
	CodeExtensionZipBomb           = "extension_zip_bomb"
	CodeExtensionManifestInvalid   = "extension_manifest_invalid"
	CodeExtensionLegacyConflict    = "extension_legacy_conflict"
	CodeExtensionPermissionDenied  = "extension_permission_denied"
	CodeExtensionNotFound          = "extension_not_found"
	CodeExtensionDisabled          = "extension_disabled"
	CodeExtensionWorkerFailed      = "extension_error"
	CodeExtensionRPCFailed         = "extension_rpc_failed"
	CodeExtensionConfigInvalid     = "extension_config_invalid"
	CodeExtensionMiddlewareAborted = "extension_middleware_aborted"
)

// ExtensionZipTooLarge: an uploaded plugin archive exceeds size or entry limits.
func ExtensionZipTooLarge(details string) *Error {
	return &Error{
		Code:    CodeExtensionZipTooLarge,
		Message: "That plugin archive is too large to install.",
		Hint:    "Use a smaller plugin archive and try again.",
		Details: clip(details),
	}
}

// ExtensionZipInvalid: an uploaded file is not a valid plugin zip archive.
func ExtensionZipInvalid(details string) *Error {
	return &Error{
		Code:    CodeExtensionZipInvalid,
		Message: "That file is not a valid plugin archive.",
		Hint:    "Check that the file is a complete zip archive, then try again.",
		Details: clip(details),
	}
}

// ExtensionZipPathTraversal: a plugin archive contains an unsafe entry path.
func ExtensionZipPathTraversal(details string) *Error {
	return &Error{
		Code:    CodeExtensionPathTraversal,
		Message: "That plugin archive contains an unsafe file path.",
		Hint:    "Remove parent folder references from the archive and package it again.",
		Details: clip(details),
	}
}

// ExtensionZipBomb: a plugin archive exceeds safe decompression ratio limits.
func ExtensionZipBomb(details string) *Error {
	return &Error{
		Code:    CodeExtensionZipBomb,
		Message: "That plugin archive expands beyond safe size limits.",
		Hint:    "Repackage the plugin with normal compression and smaller files.",
		Details: clip(details),
	}
}

// ExtensionManifestInvalid: a plugin manifest failed schema or file validation.
func ExtensionManifestInvalid(details string) *Error {
	return &Error{
		Code:    CodeExtensionManifestInvalid,
		Message: "That plugin manifest is not valid.",
		Hint:    "Check the manifest fields and permissions, then package the plugin again.",
		Details: clip(details),
	}
}

// ExtensionLegacyConflict: a plugin ID collides with an existing legacy plugin.
func ExtensionLegacyConflict(details string) *Error {
	return &Error{
		Code:    CodeExtensionLegacyConflict,
		Message: "A legacy plugin already uses that identifier.",
		Hint:    "Choose a different identifier, or remove the older plugin folder first.",
		Details: clip(details),
	}
}

// ExtensionPermissionDenied: a plugin lacks a required permission for an action.
func ExtensionPermissionDenied(details string) *Error {
	return &Error{
		Code:    CodeExtensionPermissionDenied,
		Message: "This plugin does not have permission for that action.",
		Hint:    "Grant the required permission in the plugin manifest, then reinstall it.",
		Details: clip(details),
	}
}

// ExtensionNotFound: the requested plugin or frontend asset does not exist.
func ExtensionNotFound(details string) *Error {
	return &Error{
		Code:    CodeExtensionNotFound,
		Message: "That plugin or plugin asset could not be found.",
		Hint:    "Refresh the plugin list, then try again.",
		Action:  ActionRetry,
		Details: clip(details),
	}
}

// ExtensionDisabled: a plugin is disabled or not currently active.
func ExtensionDisabled(details string) *Error {
	return &Error{
		Code:    CodeExtensionDisabled,
		Message: "This plugin is not active right now.",
		Hint:    "Enable the plugin in Settings, then try again.",
		Action:  ActionOpenSettings,
		Details: clip(details),
	}
}

// ExtensionWorkerFailed: a plugin backend worker crashed or stopped answering.
func ExtensionWorkerFailed(details string) *Error {
	return &Error{
		Code:    CodeExtensionWorkerFailed,
		Message: "The plugin background process failed to respond.",
		Hint:    "Check the plugin status in Settings and try enabling it again.",
		Action:  ActionOpenSettings,
		Details: clip(details),
	}
}

// ExtensionRPCFailed: an RPC call to a plugin backend failed.
func ExtensionRPCFailed(details string) *Error {
	return &Error{
		Code:    CodeExtensionRPCFailed,
		Message: "The plugin request failed.",
		Hint:    "Check the plugin details and try again.",
		Action:  ActionRetry,
		Details: clip(details),
	}
}

// ExtensionConfigInvalid: a plugin configuration update failed validation.
func ExtensionConfigInvalid(details string) *Error {
	return &Error{
		Code:    CodeExtensionConfigInvalid,
		Message: "That plugin configuration is not valid.",
		Hint:    "Check the settings values you entered, then save again.",
		Details: clip(details),
	}
}

// ExtensionMiddlewareAborted: an active plugin blocked a request or turn.
func ExtensionMiddlewareAborted(details string) *Error {
	return &Error{
		Code:    CodeExtensionMiddlewareAborted,
		Message: "An active plugin blocked this request.",
		Hint:    "Check your enabled plugins in Settings if this was unexpected.",
		Action:  ActionOpenSettings,
		Details: clip(details),
	}
}

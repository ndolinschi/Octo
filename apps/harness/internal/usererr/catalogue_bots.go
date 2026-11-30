package usererr

// Bot error codes sent by /v1/bots and /v1/webhooks/routines routes.
const (
	CodeBotRunning        = "bot_running"
	CodeBotDisabled       = "bot_disabled"
	CodeDelegationOff     = "delegation_disabled"
	CodeRoutineDisabled   = "routine_disabled"
	CodeBotRateLimited    = "rate_limited"
	CodeBotConflict       = "conflict"
	CodeBotNotFound       = "not_found"
	CodeBotInvalidRequest = "invalid_request"
	CodeBotUnauthorized   = "unauthorized"
	CodeBotForbidden      = "forbidden"
)

// BotRunning: an action cannot proceed while the bot is running a turn.
func BotRunning(details string) *Error {
	return &Error{
		Code:    CodeBotRunning,
		Message: "This bot is currently working.",
		Hint:    "Stop it first, or wait until it finishes.",
		Details: clip(details),
	}
}

// BotDisabled: the bot is disabled and cannot run messages or routines.
func BotDisabled(details string) *Error {
	return &Error{
		Code:    CodeBotDisabled,
		Message: "This bot is disabled.",
		Hint:    "Enable it in Settings before sending messages.",
		Action:  ActionOpenSettings,
		Details: clip(details),
	}
}

// DelegationDisabled: bot-to-bot delegation is switched off in Bots settings.
func DelegationDisabled(details string) *Error {
	return &Error{
		Code:    CodeDelegationOff,
		Message: "Bot-to-bot delegation is switched off.",
		Hint:    "Switch delegation on in Settings to delegate work.",
		Action:  ActionOpenSettings,
		Details: clip(details),
	}
}

// RoutineDisabled: a routine is paused and cannot run until enabled.
func RoutineDisabled(details string) *Error {
	return &Error{
		Code:    CodeRoutineDisabled,
		Message: "This routine is paused.",
		Hint:    "Enable the routine before running it.",
		Details: clip(details),
	}
}

// BotConflict: a bot, routine, or skill collides with an existing item.
func BotConflict(details string) *Error {
	return &Error{
		Code:    CodeBotConflict,
		Message: "That change conflicts with an existing bot item.",
		Hint:    "Refresh the list, then try again.",
		Action:  ActionRetry,
		Details: clip(details),
	}
}

// BotRateLimited: a routine exceeded its hourly run limit.
func BotRateLimited(details string) *Error {
	return &Error{
		Code:    CodeBotRateLimited,
		Message: "This routine has reached its hourly run limit.",
		Hint:    "Wait for the next hour, or run a manual test.",
		Details: clip(details),
	}
}

// WebhookUnauthorized: a routine webhook request lacked a valid bearer secret.
func WebhookUnauthorized(details string) *Error {
	return &Error{
		Code:    CodeBotUnauthorized,
		Message: "The webhook secret was missing or did not match.",
		Hint:    "Check the Authorization header, or rotate the secret.",
		Details: clip(details),
	}
}

// BotNotFound: the requested bot, routine, skill, or library item does not exist.
func BotNotFound(details string) *Error {
	return &Error{
		Code:    CodeBotNotFound,
		Message: "That bot item no longer exists.",
		Hint:    "Refresh the list, then try again.",
		Action:  ActionRetry,
		Details: clip(details),
	}
}

// BotInvalidRequest: a Bots API request failed validation.
func BotInvalidRequest(details string) *Error {
	return &Error{
		Code:    CodeBotInvalidRequest,
		Message: "That request was not valid.",
		Hint:    "Check what you entered, then try again.",
		Details: clip(details),
	}
}

// BotRemoteForbidden: paired remote devices may only toggle a routine's enabled state.
func BotRemoteForbidden(details string) *Error {
	return &Error{
		Code:    CodeBotForbidden,
		Message: "Remote devices can only toggle whether a routine is enabled.",
		Hint:    "Make other routine changes from Octo on your computer.",
		Details: clip(details),
	}
}

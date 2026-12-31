package evidence

import "context"

type actorKey struct{}

// Actor holds correlation ids for one evidence record.
type Actor struct {
	ProjectID string
	SessionID string
	AgentID   string
}

// WithActor attaches actor metadata for boundary hooks inside tool handlers.
func WithActor(ctx context.Context, a Actor) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, actorKey{}, a)
}

// ActorFrom reads actor metadata; missing fields are empty.
func ActorFrom(ctx context.Context) Actor {
	if ctx == nil {
		return Actor{}
	}
	if v, ok := ctx.Value(actorKey{}).(Actor); ok {
		return v
	}
	return Actor{}
}

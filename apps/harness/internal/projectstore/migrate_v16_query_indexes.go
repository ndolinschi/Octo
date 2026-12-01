package projectstore

import (
	"context"
	"fmt"
)

// Schema 16 adds the indexes long-history reads need. usage is looked up by agent_id
// (Agents: lastRowOf, newest API row). The session indexes (sessions by root, parent and
// agent; messages and live exchanges by session) were first added unversioned after schema 15;
// this step owns them so a database stamped 15 is upgraded honestly. All statements are
// idempotent. Own file and function so the number can be renumbered when parallel migrations land.
const queryIndexesVersion = 16

const queryIndexesSchema = `
CREATE INDEX IF NOT EXISTS usage_agent ON usage (agent_id, id);
CREATE INDEX IF NOT EXISTS sessions_root_agent ON sessions (kind, root_agent_id);
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions (kind, parent_session_id);
CREATE INDEX IF NOT EXISTS sessions_agent ON sessions (kind, agent_id);
CREATE INDEX IF NOT EXISTS messages_session_id ON messages (session_id, id DESC);
CREATE INDEX IF NOT EXISTS exchanges_session_live ON exchanges (session_id, started_at DESC) WHERE removed = 0;
`

func (d *DB) migrateV16QueryIndexes(ctx context.Context) error {
	if _, err := d.sql.ExecContext(ctx, queryIndexesSchema); err != nil {
		return fmt.Errorf("query indexes (v%d): %w", queryIndexesVersion, err)
	}
	return nil
}

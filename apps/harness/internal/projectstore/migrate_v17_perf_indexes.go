package projectstore

import (
	"context"
	"fmt"
)

// Schema 17 adds performance indexes for startup recovery, change pruning/session filtering,
// ACP agent usage lookups, session listing, command recovery, plans, and side messages.
const perfIndexesVersion = 17

const perfIndexesSchema = `
CREATE INDEX IF NOT EXISTS changes_created ON changes (created_at);
CREATE INDEX IF NOT EXISTS changes_session ON changes (session_id, id);
CREATE INDEX IF NOT EXISTS usage_agent_api ON usage (agent_id, id DESC) WHERE source = 'api' AND role IS NULL AND COALESCE(route_trigger, '') <> 'compact';
CREATE INDEX IF NOT EXISTS agents_running ON agents (id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS agents_roots ON agents (parent_id) WHERE rewound_at IS NULL;
CREATE INDEX IF NOT EXISTS sessions_main_list ON sessions (kind, archived, started_at DESC);
CREATE INDEX IF NOT EXISTS sessions_working ON sessions (kind, state) WHERE state = 'working';
CREATE INDEX IF NOT EXISTS command_runs_running ON command_runs (started_at DESC) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS plans_session_created ON plans (session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS side_messages_side ON side_messages (side_id, id);
`

func (d *DB) migrateV17PerfIndexes(ctx context.Context) error {
	if _, err := d.sql.ExecContext(ctx, perfIndexesSchema); err != nil {
		return fmt.Errorf("perf indexes (v%d): %w", perfIndexesVersion, err)
	}
	return nil
}

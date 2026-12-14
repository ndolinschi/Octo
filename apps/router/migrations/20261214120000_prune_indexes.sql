CREATE INDEX IF NOT EXISTS calls_created_at ON calls(created_at);
CREATE INDEX IF NOT EXISTS decisions_created_at ON decisions(created_at);
CREATE INDEX IF NOT EXISTS session_outcomes_updated_at ON session_outcomes(updated_at);
CREATE INDEX IF NOT EXISTS delegation_outcomes_received_at ON delegation_outcomes(received_at);

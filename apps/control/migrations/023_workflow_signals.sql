-- Workflow signals: ctx.waitForSignal(name, { timeoutMs }) is a journaled step that resolves when someone calls
-- POST /workflow-runs/:id/signal with that name (or times out). A signal that arrives before the run reaches its
-- waitForSignal is buffered in workflow_signals and consumed (oldest first, per name) when the run gets there.
ALTER TABLE workflow_steps DROP CONSTRAINT IF EXISTS workflow_steps_kind_check;
ALTER TABLE workflow_steps ADD CONSTRAINT workflow_steps_kind_check CHECK (kind IN ('run','sleep','signal'));
ALTER TABLE workflow_steps ADD COLUMN signal_name text;
ALTER TABLE workflow_steps ADD COLUMN payload jsonb;
ALTER TABLE workflow_steps ADD COLUMN received_at timestamptz;  -- signal steps: when the payload arrived; `until` is the timeout
CREATE INDEX workflow_steps_pending_signal ON workflow_steps(run_id, signal_name) WHERE kind = 'signal' AND received_at IS NULL;

CREATE TABLE workflow_signals (
  id           text PRIMARY KEY,
  run_id       text NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  name         text NOT NULL,
  payload      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  consumed_seq integer                                   -- the signal step that took it; NULL while buffered
);
CREATE INDEX workflow_signals_buffered ON workflow_signals(run_id, name, created_at) WHERE consumed_seq IS NULL;

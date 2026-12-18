CREATE TABLE IF NOT EXISTS desk.admin_audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor varchar(64) NOT NULL,
  action varchar(32) NOT NULL CHECK (action IN ('update')),
  table_name varchar(64) NOT NULL,
  row_key jsonb NOT NULL,
  changed_columns text[] NOT NULL,
  outcome varchar(16) NOT NULL CHECK (outcome IN ('success'))
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_occurred
  ON desk.admin_audit_log (occurred_at DESC, id DESC);

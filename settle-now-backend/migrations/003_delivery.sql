-- Apply inside the same transaction and schema as login_sessions.
CREATE TABLE IF NOT EXISTS ledger_requests (
  id uuid PRIMARY KEY, fingerprint text NOT NULL
);
CREATE TABLE IF NOT EXISTS push_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_digest text NOT NULL REFERENCES login_sessions(digest) ON DELETE CASCADE,
  endpoint text UNIQUE NOT NULL, keys jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS push_events (
  device uuid NOT NULL REFERENCES push_devices(id) ON DELETE CASCADE,
  event_key text NOT NULL, room_id uuid NOT NULL REFERENCES rooms(id),
  entry_id uuid NOT NULL, kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz,
  PRIMARY KEY (device,event_key)
);
CREATE INDEX IF NOT EXISTS push_queue ON push_events(created_at) WHERE claimed_at IS NULL;
ALTER TABLE ledger_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ledger_requests,push_devices,push_events FROM PUBLIC;

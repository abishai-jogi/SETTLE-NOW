-- Additive. Apply before deploying the corresponding API.
CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  entry_id uuid NOT NULL, event_key text NOT NULL, kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz,
  UNIQUE(user_id,room_id,event_key)
);
CREATE INDEX IF NOT EXISTS notifications_recent ON notifications(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS notification_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  muted uuid[] NOT NULL DEFAULT '{}',
  quiet_start time, quiet_end time, zone text NOT NULL DEFAULT 'UTC',
  reminders boolean NOT NULL DEFAULT true
);
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS last_test timestamptz;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON notifications,notification_settings FROM PUBLIC;

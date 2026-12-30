-- Existing accounts opt in from Profile settings. Only the digest is stored.
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_digest text;

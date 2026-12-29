-- Private profile details are never included in the general members response.
CREATE TABLE IF NOT EXISTS upi_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id),
  vpa text NOT NULL CHECK (length(vpa) BETWEEN 5 AND 100),
  revision uuid NOT NULL DEFAULT gen_random_uuid()
);
-- Only an accepted claim creates a financial entry. Historical settlements are unchanged.
CREATE TABLE IF NOT EXISTS upi_claims (
  id uuid PRIMARY KEY,
  room_id uuid NOT NULL REFERENCES rooms(id),
  payer uuid NOT NULL REFERENCES users(id),
  recipient uuid NOT NULL REFERENCES users(id),
  amount_paise bigint NOT NULL CHECK (amount_paise BETWEEN 1 AND 99999999999),
  state text NOT NULL DEFAULT 'WAITING' CHECK(state IN ('WAITING','CONFIRMED','DECLINED','CANCELLED')),
  created_at bigint NOT NULL,
  resolved_at bigint,
  CHECK (payer <> recipient)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_upi_pair ON upi_claims
  (room_id,least(payer,recipient),greatest(payer,recipient)) WHERE state='WAITING';
ALTER TABLE upi_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE upi_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON upi_profiles,upi_claims FROM PUBLIC;

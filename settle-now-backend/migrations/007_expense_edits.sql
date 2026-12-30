ALTER TABLE expenses ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS expense_edits (
  expense_id uuid NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision>0),
  editor uuid NOT NULL REFERENCES users(id),
  edited_at bigint NOT NULL,
  previous jsonb NOT NULL,
  replacement jsonb NOT NULL,
  PRIMARY KEY(expense_id,revision)
);
ALTER TABLE expense_edits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON expense_edits FROM PUBLIC;

CREATE TABLE IF NOT EXISTS recurring_expenses (
  source_id uuid PRIMARY KEY REFERENCES expenses(id) ON DELETE CASCADE,
  schedule_id uuid UNIQUE NOT NULL,
  day_of_month integer NOT NULL CHECK (day_of_month BETWEEN 1 AND 31),
  next_month date NOT NULL CHECK (extract(day from next_month) = 1),
  active boolean NOT NULL DEFAULT true
);
ALTER TABLE recurring_expenses ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON recurring_expenses FROM PUBLIC;

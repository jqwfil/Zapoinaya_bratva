CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS members_created_at
  ON members(created_at DESC);

INSERT OR IGNORE INTO members (id, name, name_key)
VALUES
  ('admin-gotteya', 'Готтэй Ненормисов', 'готтэй ненормисов'),
  ('admin-onyx', 'Оникс Котова', 'оникс котова');

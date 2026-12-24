CREATE TABLE IF NOT EXISTS owner_access (
  id TEXT PRIMARY KEY CHECK (id = 'owner'),
  code_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

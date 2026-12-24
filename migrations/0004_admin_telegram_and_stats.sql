ALTER TABLE members ADD COLUMN telegram_url TEXT;

CREATE TABLE IF NOT EXISTS site_counters (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO site_counters (key, value)
VALUES ('entries', 0), ('ideas', 0);

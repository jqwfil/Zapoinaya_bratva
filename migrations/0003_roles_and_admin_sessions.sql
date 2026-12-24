-- Add explicit member roles and server-side administrator sessions.
ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member';

CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS admin_sessions_expiry
  ON admin_sessions(expires_at);

-- The hash corresponds to the private administrator code shared with the owners.
INSERT INTO site_settings (key, value)
VALUES ('admin_code_hash', '6718d823bd9e1ff1e991cf382ce13a504408f1baf7e243711ade12127014e215')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;

-- Reset the requested profiles and revoke every old administrator session.
DELETE FROM admin_sessions;
DELETE FROM members
WHERE lower(name_key) IN ('мила', 'эриксон', 'оникс котова', 'готтэй ненормисов');

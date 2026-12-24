CREATE TABLE IF NOT EXISTS community_albums (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_community_albums_created ON community_albums(created_at);

CREATE TABLE IF NOT EXISTS album_items (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL,
  media_id TEXT NOT NULL UNIQUE,
  caption TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  likes_count INTEGER NOT NULL DEFAULT 0,
  source_local_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_album_items_album ON album_items(album_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_album_items_source_local
ON album_items(album_id, source_local_id)
WHERE source_local_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS album_item_comments (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_album_item_comments_item
ON album_item_comments(item_id, created_at);

CREATE TABLE IF NOT EXISTS album_item_likes (
  item_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (item_id, member_id)
);

CREATE TABLE IF NOT EXISTS album_upload_sessions (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL,
  uploader_id TEXT NOT NULL,
  expected_chunks INTEGER NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  likes_count INTEGER NOT NULL DEFAULT 0,
  source_local_id TEXT,
  legacy_comments_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_album_upload_sessions_uploader
ON album_upload_sessions(uploader_id);

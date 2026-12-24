ALTER TABLE post_comments ADD COLUMN likes_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS media_files (
  id TEXT PRIMARY KEY,
  uploader_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_files_uploader ON media_files(uploader_id);

CREATE TABLE IF NOT EXISTS media_file_chunks (
  media_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (media_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS post_attachments (
  post_id TEXT NOT NULL,
  media_id TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (post_id, media_id)
);
CREATE INDEX IF NOT EXISTS idx_post_attachments_post ON post_attachments(post_id, position);

CREATE TABLE IF NOT EXISTS comment_attachments (
  comment_id TEXT NOT NULL,
  media_id TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (comment_id, media_id)
);
CREATE INDEX IF NOT EXISTS idx_comment_attachments_comment ON comment_attachments(comment_id, position);

CREATE TABLE IF NOT EXISTS comment_replies (
  id TEXT PRIMARY KEY,
  comment_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  likes_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_comment_replies_comment ON comment_replies(comment_id, created_at);

CREATE TABLE IF NOT EXISTS comment_likes (
  comment_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (comment_id, member_id)
);
CREATE TABLE IF NOT EXISTS reply_likes (
  reply_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (reply_id, member_id)
);

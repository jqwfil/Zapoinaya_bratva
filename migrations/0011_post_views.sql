ALTER TABLE community_posts
ADD COLUMN views_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS post_views (
  post_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_post_views_post
ON post_views(post_id);

ALTER TABLE comment_replies
ADD COLUMN parent_reply_id TEXT;

CREATE INDEX IF NOT EXISTS idx_comment_replies_parent
ON comment_replies(parent_reply_id, created_at);

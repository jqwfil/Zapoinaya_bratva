CREATE TABLE IF NOT EXISTS admin_invites (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  code_hash TEXT NOT NULL UNIQUE,
  used_by_member_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_invites_used
ON admin_invites(used_by_member_id);

INSERT OR IGNORE INTO admin_invites
  (id, display_name, name_key, code_hash, used_by_member_id, used_at)
VALUES
('invite-boris','Борис Романов','борис романов','d2bb59b3c702f9806a221ca3c5de55c7261d3df303f344a5ee27eeb4d1ee14f5',NULL,NULL),
('invite-meyo','Мейо Ланмей','мейо ланмей','6eda0e41500c1319d55d9fb67f04031419efbbef2ded37e7570064597a96a87e',NULL,NULL),
('invite-fel','Фел','фел','702fb78996c0cedf347a4c0783ba59a34fd651b090deb69cb173c6da3836327b',NULL,NULL),
('invite-avel','Авель Ангелов','авель ангелов','4ba834bf2051c3ffcd914c7e7073edeec8d7dd4fbfee3b14f86359ca1bb6bc67',NULL,NULL),
('invite-yan-angelov','Ян Ангелов','ян ангелов','5d84f75457dac154a6e0655eb58d5a7ae820c89903dbb2accf10d0dcbfbdcf54',NULL,NULL),
('invite-yan-hill','Ян Хилл','ян хилл','023056067b878913169967ef1d17386472d07fd09a5c50eb06e9c937b61fd907',NULL,NULL),
('invite-kain','Кайн','кайн','016204fe5fb8cb075973b8d49095bd62b2a6a357458e87decb0da960a3a66fdb',NULL,NULL),
('invite-mimi','Мими','мими','08c6816499ca9fb877596cf6c052e22c4bfa7c581859ceb19e4a7b8a695afbec',NULL,NULL),
('invite-sebastian','Себастьян','себастьян','49fd00f585b29a957e1dce49b64cfeee65a05d6001dab771b4082a0e180b51e1',NULL,NULL),
('invite-kira','Кира','кира','39888549e70387b83ace7634f28f55c3790871ef7248a1749b4cce64c2466ef0',NULL,NULL),
('invite-lina','Лина Котьйо','лина котьйо','4fc0ac7fd1abaafbd325af1d8a7248606d90d2a4c48d3f5bb1b04f9747265e0b',NULL,NULL),
('invite-onyx','Оникс Котова','оникс котова','16938eed9169ecdff2a510ddbaafc2f862f07ac70bd69d823843f9347752899e',NULL,NULL);

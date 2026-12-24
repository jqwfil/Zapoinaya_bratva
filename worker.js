const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  }
});

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeAdminName(value) {
  return typeof value === "string"
    ? value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()
    : "";
}

function normalizeTelegramUrl(value) {
  if (typeof value !== "string" || value.trim().length > 300) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !["t.me", "telegram.me"].includes(url.hostname.toLowerCase())) return null;
    if (!url.pathname || url.pathname === "/" || url.pathname.length < 2) return null;
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

async function getMembers(env) {
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, created_at, avatar, role, telegram_url, bio FROM members ORDER BY CASE WHEN role = 'owner' THEN 0 WHEN role = 'admin' THEN 1 ELSE 2 END, created_at DESC LIMIT 200"
    ).all(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM members").first()
  ]);
  return {
    members: (rows.results || []).map(member => ({
      id: member.id,
      name: member.name,
      created_at: member.created_at,
      avatar: member.avatar,
      role: member.role,
      isAdmin: member.role === "admin" || member.role === "owner",
      isOwner: member.role === "owner",
      telegramUrl: member.telegram_url || null,
      bio: member.bio || ""
    })),
    count: Number(total?.count || 0)
  };
}

async function getStats(env) {
  const rows = await env.DB.prepare("SELECT key, value FROM site_counters").all();
  const counts = Object.fromEntries((rows.results || []).map(row => [row.key, Number(row.value || 0)]));
  return { entries: counts.entries || 0, ideas: counts.ideas || 0 };
}

async function verifyAdminToken(env, token) {
  if (typeof token !== "string" || token.length < 50 || token.length > 200) return null;
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  return await env.DB.prepare(
    "SELECT m.id, m.name, m.role FROM admin_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.role IN ('admin', 'owner') " +
    "UNION ALL " +
    "SELECT m.id, m.name, m.role FROM member_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.role IN ('admin', 'owner') LIMIT 1"
  ).bind(tokenHash, now, tokenHash, now).first();
}

async function verifyOwnerToken(env, token) {
  const member = await verifyAdminToken(env, token);
  return member?.role === "owner" ? member : null;
}

async function createAdminSession(env, memberId) {
  const adminToken = crypto.randomUUID() + crypto.randomUUID();
  const tokenHash = await sha256Hex(adminToken);
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO admin_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)"
  ).bind(tokenHash, memberId, expiresAt).run();
  return adminToken;
}

async function createMemberSession(env, memberId) {
  const memberToken = crypto.randomUUID() + crypto.randomUUID();
  const tokenHash = await sha256Hex(memberToken);
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO member_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)"
  ).bind(tokenHash, memberId, expiresAt).run();
  return memberToken;
}

async function verifyMemberToken(env, token) {
  if (typeof token !== "string" || token.length < 50 || token.length > 200) return null;
  const tokenHash = await sha256Hex(token);
  return await env.DB.prepare(
    "SELECT m.id, m.name, m.role FROM member_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? LIMIT 1"
  ).bind(tokenHash, new Date().toISOString()).first();
}

async function getRequestMember(env, request, tokenOverride) {
  const header = request.headers.get("Authorization") || "";
  const token = tokenOverride || (header.startsWith("Bearer ") ? header.slice(7) : "");
  return await verifyMemberToken(env, token) || await verifyAdminToken(env, token);
}

function buildReplyTrees(rows, likedReplyIds) {
  const nodes = new Map();
  const rootsByComment = new Map();
  (rows || []).forEach(reply => {
    nodes.set(reply.id, {
      id: reply.id,
      commentId: reply.comment_id,
      parentReplyId: reply.parent_reply_id || null,
      authorId: reply.author_id,
      authorName: reply.author_name,
      authorAvatar: reply.author_avatar || null,
      body: reply.body,
      createdAt: reply.created_at,
      likesCount: Number(reply.likes_count || 0),
      likedByMe: likedReplyIds.has(reply.id),
      replies: []
    });
  });
  nodes.forEach(reply => {
    const parent = reply.parentReplyId ? nodes.get(reply.parentReplyId) : null;
    if (parent && parent.commentId === reply.commentId) {
      parent.replies.push(reply);
    } else {
      if (!rootsByComment.has(reply.commentId)) rootsByComment.set(reply.commentId, []);
      rootsByComment.get(reply.commentId).push(reply);
    }
  });
  return rootsByComment;
}

async function getWallPosts(env, memberId = null) {
  const postScope = "(SELECT id FROM community_posts ORDER BY created_at DESC LIMIT 100)";
  const [postsResult, commentsResult, postFilesResult, commentFilesResult, repliesResult] = await Promise.all([
    env.DB.prepare("SELECT p.id, p.author_name, m.avatar AS author_avatar, p.kind, p.message, p.created_at, p.likes_count, p.views_count, (SELECT COUNT(*) FROM post_comments pc WHERE pc.post_id = p.id) AS comments_count FROM community_posts p LEFT JOIN members m ON m.id = p.author_id ORDER BY p.created_at DESC LIMIT 100").all(),
    memberId
      ? env.DB.prepare("SELECT c.id, c.post_id, c.author_id, c.author_name, m.avatar AS author_avatar, c.body, c.created_at, c.likes_count FROM post_comments c LEFT JOIN members m ON m.id = c.author_id WHERE c.post_id IN " + postScope + " ORDER BY c.created_at ASC LIMIT 2000").all()
      : Promise.resolve({ results: [] }),
    env.DB.prepare("SELECT pa.post_id, mf.id, mf.file_name, mf.mime_type, mf.size_bytes FROM post_attachments pa JOIN media_files mf ON mf.id = pa.media_id WHERE pa.post_id IN " + postScope + " ORDER BY pa.position ASC").all(),
    memberId
      ? env.DB.prepare("SELECT ca.comment_id, mf.id, mf.file_name, mf.mime_type, mf.size_bytes FROM comment_attachments ca JOIN media_files mf ON mf.id = ca.media_id WHERE ca.comment_id IN (SELECT id FROM post_comments WHERE post_id IN " + postScope + ") ORDER BY ca.position ASC").all()
      : Promise.resolve({ results: [] }),
    memberId
      ? env.DB.prepare("SELECT r.id, r.comment_id, r.parent_reply_id, r.author_id, r.author_name, m.avatar AS author_avatar, r.body, r.created_at, r.likes_count FROM comment_replies r LEFT JOIN members m ON m.id = r.author_id WHERE r.comment_id IN (SELECT id FROM post_comments WHERE post_id IN " + postScope + ") ORDER BY r.created_at ASC LIMIT 8000").all()
      : Promise.resolve({ results: [] })
  ]);
  const posts = postsResult.results || [];
  if (!posts.length) return { posts: [] };

  const postLikesByMe = new Set();
  const commentLikesByMe = new Set();
  const replyLikesByMe = new Set();
  if (memberId) {
    const [postLikes, commentLikes, replyLikes] = await Promise.all([
      env.DB.prepare("SELECT post_id FROM post_likes WHERE member_id = ? AND post_id IN " + postScope).bind(memberId).all(),
      env.DB.prepare("SELECT comment_id FROM comment_likes WHERE member_id = ? AND comment_id IN (SELECT id FROM post_comments WHERE post_id IN " + postScope + ")").bind(memberId).all(),
      env.DB.prepare("SELECT reply_id FROM reply_likes WHERE member_id = ? AND reply_id IN (SELECT id FROM comment_replies WHERE comment_id IN (SELECT id FROM post_comments WHERE post_id IN " + postScope + "))").bind(memberId).all()
    ]);
    (postLikes.results || []).forEach(row => postLikesByMe.add(row.post_id));
    (commentLikes.results || []).forEach(row => commentLikesByMe.add(row.comment_id));
    (replyLikes.results || []).forEach(row => replyLikesByMe.add(row.reply_id));
  }

  const postAttachments = new Map();
  (postFilesResult.results || []).forEach(file => {
    if (!postAttachments.has(file.post_id)) postAttachments.set(file.post_id, []);
    postAttachments.get(file.post_id).push({ id: file.id, fileName: file.file_name, mimeType: file.mime_type, sizeBytes: Number(file.size_bytes || 0) });
  });
  const commentAttachments = new Map();
  (commentFilesResult.results || []).forEach(file => {
    if (!commentAttachments.has(file.comment_id)) commentAttachments.set(file.comment_id, []);
    commentAttachments.get(file.comment_id).push({ id: file.id, fileName: file.file_name, mimeType: file.mime_type, sizeBytes: Number(file.size_bytes || 0) });
  });
  const repliesByComment = buildReplyTrees(repliesResult.results || [], replyLikesByMe);
  const commentsByPost = new Map();
  (commentsResult.results || []).forEach(comment => {
    if (!commentsByPost.has(comment.post_id)) commentsByPost.set(comment.post_id, []);
    commentsByPost.get(comment.post_id).push({
      id: comment.id, authorName: comment.author_name, authorAvatar: comment.author_avatar || null, body: comment.body, createdAt: comment.created_at,
      attachments: commentAttachments.get(comment.id) || [], likesCount: Number(comment.likes_count || 0),
      likedByMe: commentLikesByMe.has(comment.id), replies: repliesByComment.get(comment.id) || []
    });
  });
  return {
    posts: posts.map(post => ({
      id: post.id, authorName: post.author_name, authorAvatar: post.author_avatar || null, kind: post.kind, message: post.message,
      createdAt: post.created_at, likesCount: Number(post.likes_count || 0), likedByMe: postLikesByMe.has(post.id),
      viewsCount: Number(post.views_count || 0), commentsCount: Number(post.comments_count || 0),
      attachments: postAttachments.get(post.id) || [], comments: commentsByPost.get(post.id) || []
    }))
  };
}


async function getCommunityAlbums(env, memberId = null) {
  const [albumsResult, itemsResult, commentsResult, commentLikeCountsResult, commentLikesByMeResult, likesResult, repliesResult, replyLikesResult] = await Promise.all([
    env.DB.prepare("SELECT id, name, created_at FROM community_albums ORDER BY created_at DESC, name COLLATE NOCASE").all(),
    env.DB.prepare(
      "SELECT ai.id, ai.album_id, ai.media_id, ai.caption, ai.author_name, ai.created_at, ai.likes_count, ai.source_local_id, mf.file_name, mf.mime_type, mf.size_bytes, (SELECT COUNT(*) FROM album_item_comments ac WHERE ac.item_id = ai.id) AS comments_count " +
      "FROM album_items ai JOIN media_files mf ON mf.id = ai.media_id ORDER BY ai.created_at DESC LIMIT 3000"
    ).all(),
    memberId
      ? env.DB.prepare(
        "SELECT c.id, c.item_id, c.author_id, c.author_name, m.avatar AS author_avatar, c.body, c.created_at FROM album_item_comments c LEFT JOIN members m ON m.id = c.author_id " +
        "WHERE item_id IN (SELECT id FROM album_items) ORDER BY created_at ASC LIMIT 12000"
      ).all()
      : Promise.resolve({ results: [] }),
    memberId
      ? env.DB.prepare(
        "SELECT comment_id, COUNT(*) AS likes_count FROM comment_likes " +
        "WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items)) GROUP BY comment_id"
      ).all()
      : Promise.resolve({ results: [] }),
    memberId
      ? env.DB.prepare(
        "SELECT comment_id FROM comment_likes WHERE member_id = ? AND comment_id IN " +
        "(SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items))"
      ).bind(memberId).all()
      : Promise.resolve({ results: [] }),
    memberId
      ? env.DB.prepare("SELECT item_id FROM album_item_likes WHERE member_id = ?").bind(memberId).all()
      : Promise.resolve({ results: [] }),
    memberId
      ? env.DB.prepare(
        "SELECT r.id, r.comment_id, r.parent_reply_id, r.author_id, r.author_name, m.avatar AS author_avatar, r.body, r.created_at, r.likes_count FROM comment_replies r LEFT JOIN members m ON m.id = r.author_id " +
        "WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items)) " +
        "ORDER BY created_at ASC LIMIT 24000"
      ).all()
      : Promise.resolve({ results: [] }),
    memberId
      ? env.DB.prepare(
        "SELECT reply_id FROM reply_likes WHERE member_id = ? AND reply_id IN " +
        "(SELECT id FROM comment_replies WHERE comment_id IN " +
        "(SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items)))"
      ).bind(memberId).all()
      : Promise.resolve({ results: [] })
  ]);
  const likedReplies = new Set((replyLikesResult.results || []).map(row => row.reply_id));
  const repliesByComment = buildReplyTrees(repliesResult.results || [], likedReplies);
  const commentLikeCounts = new Map((commentLikeCountsResult.results || []).map(row => [row.comment_id, Number(row.likes_count || 0)]));
  const likedCommentsByMe = new Set((commentLikesByMeResult.results || []).map(row => row.comment_id));
  const commentsByItem = new Map();
  (commentsResult.results || []).forEach(comment => {
    if (!commentsByItem.has(comment.item_id)) commentsByItem.set(comment.item_id, []);
    commentsByItem.get(comment.item_id).push({
      id: comment.id,
      author: comment.author_name,
      authorAvatar: comment.author_avatar || null,
      body: comment.body,
      at: comment.created_at,
      likesCount: commentLikeCounts.get(comment.id) || 0,
      likedByMe: likedCommentsByMe.has(comment.id),
      replies: repliesByComment.get(comment.id) || []
    });
  });
  const likedItems = new Set((likesResult.results || []).map(row => row.item_id));
  const itemsByAlbum = new Map();
  (itemsResult.results || []).forEach(item => {
    if (!itemsByAlbum.has(item.album_id)) itemsByAlbum.set(item.album_id, []);
    itemsByAlbum.get(item.album_id).push({
      id: item.id,
      mediaId: item.media_id,
      name: item.file_name,
      type: item.mime_type,
      sizeBytes: Number(item.size_bytes || 0),
      caption: item.caption || "",
      author: item.author_name,
      createdAt: item.created_at,
      likes: Number(item.likes_count || 0),
      liked: likedItems.has(item.id),
      sourceLocalId: item.source_local_id || null,
      commentsCount: Number(item.comments_count || 0),
      comments: commentsByItem.get(item.id) || [],
      mediaUrl: "/api/media/" + encodeURIComponent(item.media_id)
    });
  });
  return {
    albums: (albumsResult.results || []).map(album => ({
      id: album.id,
      name: album.name,
      createdAt: album.created_at,
      items: itemsByAlbum.get(album.id) || []
    }))
  };
}

const ALBUM_UPLOAD_CHUNK_SIZE = 900000;
const MAX_ALBUM_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_MEDIA_PER_ITEM = 3;
const MEDIA_CHUNK_CHARS = 1200000;
const ALLOWED_MEDIA_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif", "image/avif",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp3", "audio/mp4", "audio/x-m4a", "audio/aac",
  "audio/wav", "audio/x-wav", "audio/ogg", "audio/webm", "audio/flac"
]);

function cleanFileName(value) {
  const name = typeof value === "string" ? value.replace(/[\\/\\u0000-\\u001f\\u007f]/g, "_").trim() : "";
  return (name || "media-file").slice(0, 160);
}

function parseMediaData(payload) {
  const mimeType = typeof payload?.mimeType === "string" ? payload.mimeType.toLowerCase() : "";
  const dataUrl = typeof payload?.dataUrl === "string" ? payload.dataUrl : "";
  const prefix = "data:" + mimeType + ";base64,";
  if (!ALLOWED_MEDIA_TYPES.has(mimeType) || !dataUrl.startsWith(prefix)) return null;
  const base64 = dataUrl.slice(prefix.length);
  if (!base64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) return null;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const sizeBytes = Math.max(0, Math.floor(base64.length * 3 / 4) - padding);
  if (!sizeBytes || sizeBytes > MAX_MEDIA_BYTES) return null;
  return { mimeType, base64, sizeBytes, fileName: cleanFileName(payload?.fileName) };
}

async function insertMediaFile(env, uploaderId, payload) {
  const media = parseMediaData(payload);
  if (!media) throw new Error("Файл не поддерживается или превышает 8 МБ. Используй JPG, PNG, GIF, WebP, MP4, WebM, MOV, MP3, WAV, OGG, AAC или FLAC.");
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      "INSERT INTO media_files (id, uploader_id, file_name, mime_type, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(id, uploaderId, media.fileName, media.mimeType, media.sizeBytes, createdAt)
  ];
  for (let offset = 0, index = 0; offset < media.base64.length; offset += MEDIA_CHUNK_CHARS, index++) {
    statements.push(
      env.DB.prepare(
        "INSERT INTO media_file_chunks (media_id, chunk_index, data) VALUES (?, ?, ?)"
      ).bind(id, index, media.base64.slice(offset, offset + MEDIA_CHUNK_CHARS))
    );
  }
  await env.DB.batch(statements);
  return { id, fileName: media.fileName, mimeType: media.mimeType, sizeBytes: media.sizeBytes };
}

async function validateOwnedMedia(env, mediaIds, uploaderId) {
  if (!Array.isArray(mediaIds)) return [];
  if (mediaIds.length > MAX_MEDIA_PER_ITEM) throw new Error("Можно прикрепить не больше трёх файлов.");
  const ids = [...new Set(mediaIds.filter(id => typeof id === "string" && id.length <= 100))];
  if (!ids.length) return [];
  if (ids.length !== mediaIds.length) throw new Error("Вложения содержат повторяющиеся или неверные идентификаторы.");
  const placeholders = ids.map(() => "?").join(",");
  const result = await env.DB.prepare(
    "SELECT id FROM media_files WHERE uploader_id = ? AND id IN (" + placeholders + ") AND NOT EXISTS (SELECT 1 FROM post_attachments WHERE media_id = media_files.id) AND NOT EXISTS (SELECT 1 FROM comment_attachments WHERE media_id = media_files.id) AND NOT EXISTS (SELECT 1 FROM album_items WHERE media_id = media_files.id)"
  ).bind(uploaderId, ...ids).all();
  const found = new Set((result.results || []).map(row => row.id));
  if (found.size !== ids.length) throw new Error("Одно из вложений не принадлежит твоему аккаунту или уже удалено.");
  return ids;
}

async function addPostAttachments(env, postId, mediaIds) {
  const statements = mediaIds.map((mediaId, index) =>
    env.DB.prepare("INSERT INTO post_attachments (post_id, media_id, position) VALUES (?, ?, ?)").bind(postId, mediaId, index)
  );
  if (statements.length) await env.DB.batch(statements);
}

async function addCommentAttachments(env, commentId, mediaIds) {
  const statements = mediaIds.map((mediaId, index) =>
    env.DB.prepare("INSERT INTO comment_attachments (comment_id, media_id, position) VALUES (?, ?, ?)").bind(commentId, mediaId, index)
  );
  if (statements.length) await env.DB.batch(statements);
}

async function deleteMediaIds(env, ids) {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (!uniqueIds.length) return;
  const statements = [];
  for (const id of uniqueIds) {
    statements.push(env.DB.prepare("DELETE FROM media_file_chunks WHERE media_id = ?").bind(id));
    statements.push(env.DB.prepare("DELETE FROM media_files WHERE id = ?").bind(id));
  }
  await env.DB.batch(statements);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/members/check") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные профиля." }, 400); }
      const memberId = typeof payload?.id === "string" ? payload.id : "";
      if (!memberId || memberId.length > 100) return json({ error: "Профиль не найден." }, 400);
      try {
        const member = await env.DB.prepare(
          "SELECT id, name, role, telegram_url, avatar, bio FROM members WHERE id = ? LIMIT 1"
        ).bind(memberId).first();
        if (!member) return json({ member: null }, 404);
        return json({
          member: {
            id: member.id,
            name: member.name,
            role: member.role,
            isAdmin: member.role === "admin" || member.role === "owner",
            isOwner: member.role === "owner",
            telegramUrl: member.telegram_url || null,
            avatar: member.avatar || null,
            bio: member.bio || ""
          }
        });
      } catch {
        return json({ error: "Не удалось проверить сохранённый профиль." }, 500);
      }
    }

    if (url.pathname === "/api/admin/profile") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные профиля." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Изменять профиль могут только действующие администраторы." }, 403);
      const bio = typeof payload?.bio === "string" ? payload.bio.trim() : "";
      if (bio.length > 500) return json({ error: "Описание «О себе» не должно превышать 500 символов." }, 400);
      let telegramUrl = null;
      const rawTelegram = typeof payload?.telegramUrl === "string" ? payload.telegramUrl.trim() : "";
      if (rawTelegram) {
        telegramUrl = normalizeTelegramUrl(rawTelegram);
        if (!telegramUrl) return json({ error: "Укажи ссылку Telegram в формате https://t.me/название_канала или оставь поле пустым." }, 400);
      }
      try {
        await env.DB.prepare("UPDATE members SET bio = ?, telegram_url = ? WHERE id = ? AND role IN ('admin', 'owner')")
          .bind(bio, telegramUrl, admin.id).run();
        return json({ success: true, profile: { bio, telegramUrl } });
      } catch {
        return json({ error: "Не удалось сохранить профиль администратора." }, 500);
      }
    }

    if (url.pathname === "/api/members/bio") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные описания." }, 400); }

      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы редактировать профиль, сначала войди в сообщество." }, 401);
      if (member.role !== "member") return json({ error: "Для администратора описание редактируется в административном редакторе профиля." }, 403);

      const bio = typeof payload?.bio === "string" ? payload.bio.trim() : "";
      if (bio.length > 500) return json({ error: "Описание «О себе» не должно превышать 500 символов." }, 400);

      try {
        await env.DB.prepare("UPDATE members SET bio = ? WHERE id = ? AND role = 'member'")
          .bind(bio, member.id).run();
        return json({ success: true, bio });
      } catch {
        return json({ error: "Не удалось сохранить описание профиля." }, 500);
      }
    }

    if (url.pathname === "/api/members/telegram") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные Telegram-ссылки." }, 400); }

      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы добавить Telegram-канал, сначала войди в свой профиль." }, 401);

      const rawTelegram = typeof payload?.telegramUrl === "string" ? payload.telegramUrl.trim() : "";
      if (rawTelegram.length > 300) return json({ error: "Ссылка не должна превышать 300 символов." }, 400);
      let telegramUrl = null;
      if (rawTelegram) {
        telegramUrl = normalizeTelegramUrl(rawTelegram);
        if (!telegramUrl) return json({ error: "Укажи ссылку в формате https://t.me/название_канала или оставь поле пустым." }, 400);
      }

      try {
        await env.DB.prepare("UPDATE members SET telegram_url = ? WHERE id = ?")
          .bind(telegramUrl, member.id).run();
        return json({ success: true, telegramUrl });
      } catch {
        return json({ error: "Не удалось сохранить Telegram-ссылку." }, 500);
      }
    }

    if (url.pathname === "/api/members/name") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные нового ника." }, 400); }

      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы менять ник, сначала войди в свой профиль." }, 401);

      const name = typeof payload?.name === "string"
        ? payload.name.normalize("NFKC").trim().replace(/\s+/gu, " ")
        : "";
      if (name.length < 2 || name.length > 28 || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,27}$/u.test(name)) {
        return json({
          error: "Ник должен содержать от 2 до 28 символов: буквы, цифры, пробел, точку, дефис или подчёркивание."
        }, 400);
      }

      const nameKey = normalizeAdminName(name);
      const oldName = member.name;
      if (nameKey === "готтэй ненормисов" && member.id !== "admin-gotteya") {
        return json({ error: "Этот ник зарезервирован за владельцем сообщества." }, 409);
      }
      try {
        const existingMember = await env.DB.prepare(
          "SELECT id FROM members WHERE name_key = ? AND id <> ? LIMIT 1"
        ).bind(nameKey, member.id).first();
        if (existingMember) return json({ error: "Этот ник уже занят. Выбери другой." }, 409);

        const reservedInvite = await env.DB.prepare(
          "SELECT id FROM admin_invites WHERE name_key = ? AND (used_by_member_id IS NULL OR used_by_member_id <> ?) LIMIT 1"
        ).bind(nameKey, member.id).first();
        if (reservedInvite) return json({ error: "Этот ник зарезервирован для другого администратора. Выбери другой." }, 409);

        await env.DB.batch([
          env.DB.prepare("UPDATE members SET name = ?, name_key = ? WHERE id = ?").bind(name, nameKey, member.id),
          env.DB.prepare("UPDATE admin_invites SET display_name = ? WHERE used_by_member_id = ?").bind(name, member.id),
          env.DB.prepare("UPDATE community_posts SET author_name = ? WHERE author_id = ?").bind(name, member.id),
          env.DB.prepare("UPDATE post_comments SET author_name = ? WHERE author_id = ?").bind(name, member.id),
          env.DB.prepare("UPDATE comment_replies SET author_name = ? WHERE author_id = ?").bind(name, member.id),
          env.DB.prepare("UPDATE album_item_comments SET author_name = ? WHERE author_id = ?").bind(name, member.id),
          env.DB.prepare("UPDATE album_items SET author_name = ? WHERE author_name = ?").bind(name, oldName)
        ]);
        return json({
          success: true,
          member: {
            id: member.id,
            name,
            role: member.role
          }
        });
      } catch (error) {
        if (/unique|constraint/i.test(String(error?.message || error))) {
          return json({ error: "Этот ник уже занят или зарезервирован. Выбери другой." }, 409);
        }
        return json({ error: "Не удалось изменить ник. Попробуй ещё раз." }, 500);
      }
    }

    if (url.pathname === "/api/members/avatar") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные аватара." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы менять аватар, сначала войди в свой профиль." }, 401);
      const avatar = typeof payload?.avatar === "string" ? payload.avatar : "";
      if (!avatar || avatar.length > 120000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(avatar)) {
        return json({ error: "Аватар должен быть изображением JPG допустимого размера." }, 400);
      }
      try {
        await env.DB.prepare("UPDATE members SET avatar = ? WHERE id = ?").bind(avatar, member.id).run();
        return json({ success: true, avatar });
      } catch {
        return json({ error: "Не удалось сохранить новый аватар." }, 500);
      }
    }

    if (url.pathname === "/api/members") {
      if (request.method === "GET") {
        try { return json(await getMembers(env)); }
        catch { return json({ error: "Не удалось загрузить список участников." }, 500); }
      }

      if (request.method === "POST") {
        let payload;
        try { payload = await request.json(); }
        catch { return json({ error: "Отправь данные профиля в корректном формате." }, 400); }

        const name = typeof payload?.name === "string"
          ? payload.name.normalize("NFKC").trim().replace(/\s+/gu, " ")
          : "";

        if (name.length < 2 || name.length > 28 || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,27}$/u.test(name)) {
          return json({
            error: "Имя должно содержать от 2 до 28 символов: буквы, цифры, пробел, точку, дефис или подчёркивание."
          }, 400);
        }

        const avatar = typeof payload?.avatar === "string" && payload.avatar ? payload.avatar : null;
        if (avatar && (
          avatar.length > 120000 ||
          !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(avatar)
        )) {
          return json({ error: "Аватар должен быть JPG и не превышать допустимый размер." }, 400);
        }

        const nameKey = normalizeAdminName(name);
        const invite = await env.DB.prepare(
          "SELECT id, code_hash, used_by_member_id FROM admin_invites WHERE name_key = ? LIMIT 1"
        ).bind(nameKey).first();
        const inviteCode = typeof payload?.adminInviteCode === "string" ? payload.adminInviteCode.trim() : "";
        let invitedAdmin = false;
        let inviteId = null;

        if (invite) {
          if (!inviteCode || await sha256Hex(inviteCode) !== invite.code_hash) {
            return json({ error: "Для этого имени нужен персональный код приглашения администратора." }, 403);
          }
          if (invite.used_by_member_id) {
            const existingInvitedMember = await env.DB.prepare(
              "SELECT id FROM members WHERE id = ? LIMIT 1"
            ).bind(invite.used_by_member_id).first();
            if (existingInvitedMember) {
              return json({ error: "Профиль администратора уже создан. Войди с тем же именем и персональным кодом." }, 409);
            }
          }
          invitedAdmin = true;
          inviteId = invite.id;
        }

        const adminIds = {
          "готтэй ненормисов": "admin-gotteya",
        };
        const adminId = adminIds[nameKey] || null;
        let role = invitedAdmin ? "admin" : "member";
        let id = crypto.randomUUID();
        let telegramUrl = null;

        if (adminId) {
          telegramUrl = normalizeTelegramUrl(payload?.telegramUrl);
          if (!telegramUrl) {
            return json({ error: "Для имени администратора нужна действующая ссылка вида https://t.me/название_канала." }, 400);
          }
          role = nameKey === "готтэй ненормисов" ? "owner" : "admin";
          id = adminId;
        }

        try {
          if (inviteId) {
            const now = new Date().toISOString();
            const results = await env.DB.batch([
              env.DB.prepare(
                "UPDATE admin_invites SET used_by_member_id = ?, used_at = ? WHERE id = ? AND code_hash = ?"
              ).bind(id, now, inviteId, invite.code_hash),
              env.DB.prepare(
                "INSERT INTO members (id, name, name_key, avatar, role, telegram_url) SELECT ?, ?, ?, ?, 'admin', NULL WHERE EXISTS (SELECT 1 FROM admin_invites WHERE id = ? AND code_hash = ? AND used_by_member_id = ?)"
              ).bind(id, name, nameKey, avatar, inviteId, invite.code_hash, id)
            ]);
            if (Number(results?.[0]?.meta?.changes || 0) !== 1 || Number(results?.[1]?.meta?.changes || 0) !== 1) {
              return json({ error: "Код администратора уже использован для другого профиля. Обратись к владельцу." }, 409);
            }
          } else {
            await env.DB.prepare(
              "INSERT INTO members (id, name, name_key, avatar, role, telegram_url) VALUES (?, ?, ?, ?, ?, ?)"
            ).bind(id, name, nameKey, avatar, role, telegramUrl).run();
          }
        } catch (error) {
          const message = String(error?.message || error);
          if (/unique|constraint/i.test(message)) {
            return json({ error: "Это имя уже занято. Войди в существующий профиль." }, 409);
          }
          return json({ error: "Не удалось сохранить регистрацию. Попробуй ещё раз." }, 500);
        }

        const adminToken = role === "admin" || role === "owner" ? await createAdminSession(env, id) : null;
        const memberToken = await createMemberSession(env, id);
        const result = await getMembers(env);
        return json({
          success: true,
          member: { id, name, avatar, role, telegramUrl },
          adminToken,
          memberToken,
          members: result.members,
          count: result.count
        }, 201);
      }

      return json({ error: "Метод не поддерживается." }, 405);
    }

    if (url.pathname === "/api/members/remove") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные исключения." }, 400); }
      const actor = await verifyAdminToken(env, payload?.token);
      if (!actor) return json({ error: "Исключать участников могут только администраторы." }, 403);
      const targetId = typeof payload?.memberId === "string" ? payload.memberId : "";
      if (!targetId || targetId.length > 100) return json({ error: "Участник не найден." }, 400);
      if (targetId === actor.id) return json({ error: "Нельзя исключить самого себя. Для этого используй выход из группы." }, 400);
      const target = await env.DB.prepare("SELECT id, name, role FROM members WHERE id = ? LIMIT 1").bind(targetId).first();
      if (!target) return json({ error: "Этот профиль уже удалён." }, 404);
      if (target.role === "owner" && actor.role !== "owner") {
        return json({ error: "Владельца сообщества может исключить только владелец." }, 403);
      }
      try {
        const mediaRows = await env.DB.prepare("SELECT id FROM media_files WHERE uploader_id = ? AND NOT EXISTS (SELECT 1 FROM post_attachments WHERE media_id = media_files.id) AND NOT EXISTS (SELECT 1 FROM comment_attachments WHERE media_id = media_files.id) AND NOT EXISTS (SELECT 1 FROM album_items WHERE media_id = media_files.id)").bind(targetId).all();
        const mediaIds = (mediaRows.results || []).map(row => row.id);
        await env.DB.batch([
          env.DB.prepare("UPDATE community_posts SET likes_count = MAX(0, likes_count - (SELECT COUNT(*) FROM post_likes WHERE post_id = community_posts.id AND member_id = ?)) WHERE id IN (SELECT post_id FROM post_likes WHERE member_id = ?)").bind(targetId, targetId),
          env.DB.prepare("DELETE FROM post_likes WHERE member_id = ?").bind(targetId),
          env.DB.prepare("UPDATE post_comments SET likes_count = MAX(0, likes_count - (SELECT COUNT(*) FROM comment_likes WHERE comment_id = post_comments.id AND member_id = ?)) WHERE id IN (SELECT comment_id FROM comment_likes WHERE member_id = ?)").bind(targetId, targetId),
          env.DB.prepare("DELETE FROM comment_likes WHERE member_id = ?").bind(targetId),
          env.DB.prepare("UPDATE comment_replies SET likes_count = MAX(0, likes_count - (SELECT COUNT(*) FROM reply_likes WHERE reply_id = comment_replies.id AND member_id = ?)) WHERE id IN (SELECT reply_id FROM reply_likes WHERE member_id = ?)").bind(targetId, targetId),
          env.DB.prepare("DELETE FROM reply_likes WHERE member_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM member_sessions WHERE member_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM admin_sessions WHERE member_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM album_upload_sessions WHERE uploader_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM members WHERE id = ?").bind(targetId)
        ]);
        await deleteMediaIds(env, mediaIds);
        return json({ success: true, removed: true, memberId: targetId, name: target.name });
      } catch {
        return json({ error: "Не удалось исключить участника." }, 500);
      }
    }

    if (url.pathname === "/api/admin/channel") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные Telegram-канала." }, 400); }

      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Добавлять канал могут только вошедшие администраторы." }, 403);

      const telegramUrl = normalizeTelegramUrl(payload?.telegramUrl);
      if (!telegramUrl) {
        return json({ error: "Укажи действующую ссылку вида https://t.me/название_канала." }, 400);
      }

      try {
        const updated = await env.DB.prepare(
          "UPDATE members SET telegram_url = ? WHERE id = ? AND role IN ('admin', 'owner')"
        ).bind(telegramUrl, admin.id).run();
        if (!updated.meta?.changes) return json({ error: "Профиль администратора не найден или права уже изменены." }, 403);
        return json({ success: true, telegramUrl });
      } catch {
        return json({ error: "Не удалось сохранить Telegram-канал. Попробуй ещё раз." }, 500);
      }
    }

    if (url.pathname === "/api/members/demote") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные разжалования." }, 400); }
      const owner = await verifyOwnerToken(env, payload?.token);
      if (!owner) return json({ error: "Разжаловать администраторов может только владелец сообщества." }, 403);
      const targetId = typeof payload?.memberId === "string" ? payload.memberId : "";
      if (!targetId || targetId.length > 100) return json({ error: "Администратор не найден." }, 400);
      if (targetId === owner.id) return json({ error: "Владелец не может разжаловать сам себя." }, 400);
      const target = await env.DB.prepare("SELECT id, name, role FROM members WHERE id = ? LIMIT 1").bind(targetId).first();
      if (!target || target.role !== "admin") return json({ error: "Этот администратор уже не имеет прав администратора." }, 404);
      try {
        await env.DB.batch([
          env.DB.prepare("UPDATE members SET role = 'member', telegram_url = NULL WHERE id = ? AND role = 'admin'").bind(targetId),
          env.DB.prepare("DELETE FROM admin_sessions WHERE member_id = ?").bind(targetId)
        ]);
        return json({ success: true, demoted: true, memberId: targetId, name: target.name });
      } catch {
        return json({ error: "Не удалось разжаловать администратора." }, 500);
      }
    }

    if (url.pathname === "/api/members/promote") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные назначения администратора." }, 400); }

      const owner = await verifyOwnerToken(env, payload?.token);
      if (!owner) return json({ error: "Назначать администраторов может только владелец сообщества." }, 403);

      const targetId = typeof payload?.memberId === "string" ? payload.memberId : "";
      if (!targetId || targetId.length > 100) return json({ error: "Участник не найден." }, 400);
      if (targetId === owner.id) return json({ error: "Владелец уже имеет права администратора." }, 400);

      const target = await env.DB.prepare("SELECT id, name, role FROM members WHERE id = ? LIMIT 1").bind(targetId).first();
      if (!target) return json({ error: "Этот профиль уже удалён." }, 404);
      if (target.role !== "member") return json({ error: "Назначить можно только обычного участника." }, 409);

      try {
        const updated = await env.DB.prepare(
          "UPDATE members SET role = 'admin' WHERE id = ? AND role = 'member'"
        ).bind(targetId).run();
        if (!updated.meta?.changes) return json({ error: "Роль участника уже изменилась. Обнови список." }, 409);
        return json({ success: true, promoted: true, memberId: targetId, name: target.name, role: "admin" });
      } catch {
        return json({ error: "Не удалось назначить администратора." }, 500);
      }
    }

    if (url.pathname === "/api/members/leave") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные для выхода." }, 400); }

      const memberId = typeof payload?.id === "string" ? payload.id : "";
      if (!memberId || memberId.length > 100) return json({ error: "Профиль не найден." }, 400);

      let member = await verifyMemberToken(env, payload?.memberToken);
      if (!member) member = await verifyAdminToken(env, payload?.adminToken);
      if (!member || member.id !== memberId) {
        return json({ error: "Не удалось подтвердить, что это твой профиль. Войди в аккаунт и попробуй снова." }, 403);
      }
      if (member.role === "owner") {
        return json({ error: "Владелец не может удалить единственный профиль владельца. Сначала передай владение." }, 403);
      }

      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM member_sessions WHERE member_id = ?").bind(memberId),
          env.DB.prepare("DELETE FROM admin_sessions WHERE member_id = ?").bind(memberId),
          env.DB.prepare("DELETE FROM members WHERE id = ?").bind(memberId)
        ]);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось удалить профиль. Попробуй ещё раз." }, 500);
      }
    }

    if (url.pathname === "/api/admin/login") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные входа." }, 400); }

      const nameKey = normalizeAdminName(payload?.name);
      const invite = await env.DB.prepare(
        "SELECT i.code_hash, i.used_by_member_id FROM admin_invites i " +
        "LEFT JOIN members m ON m.id = i.used_by_member_id " +
        "WHERE i.name_key = ? OR (i.used_by_member_id IS NOT NULL AND m.name_key = ?) " +
        "ORDER BY CASE WHEN m.name_key = ? THEN 0 ELSE 1 END LIMIT 1"
      ).bind(nameKey, nameKey, nameKey).first();

      if (invite) {
        const inviteCode = typeof payload?.adminInviteCode === "string" ? payload.adminInviteCode.trim() : "";
        if (!inviteCode || await sha256Hex(inviteCode) !== invite.code_hash) {
          return json({ error: "Неверный персональный код администратора." }, 403);
        }
        if (!invite.used_by_member_id) {
          return json({ error: "Профиль администратора ещё не зарегистрирован. Вступи с этим именем и персональным кодом." }, 404);
        }
        const member = await env.DB.prepare(
          "SELECT id, name, avatar, telegram_url, role FROM members WHERE id = ? AND role = 'admin' LIMIT 1"
        ).bind(invite.used_by_member_id).first();
        if (!member) {
          return json({ error: "Права администратора для этого профиля отключены владельцем." }, 403);
        }
        const adminToken = await createAdminSession(env, member.id);
        const memberToken = await createMemberSession(env, member.id);
        return json({
          success: true,
          member: { id: member.id, name: member.name, avatar: member.avatar, role: member.role, telegramUrl: member.telegram_url || null },
          adminToken,
          memberToken
        });
      }

      const adminIds = {
        "готтэй ненормисов": "admin-gotteya",
      };

      let member = await env.DB.prepare(
        "SELECT id, name, avatar, telegram_url, role FROM members WHERE name_key = ? AND role = 'owner' LIMIT 1"
      ).bind(nameKey).first();
      if (!member) {
        const legacyOwnerId = adminIds[nameKey];
        if (legacyOwnerId) {
          member = await env.DB.prepare(
            "SELECT id, name, avatar, telegram_url, role FROM members WHERE id = ? AND role = 'owner' LIMIT 1"
          ).bind(legacyOwnerId).first();
        }
      }
      if (!member) return json({ error: "Владелец с таким ником не найден. Проверь актуальный ник." }, 404);

      const ownerCode = typeof payload?.adminInviteCode === "string" ? payload.adminInviteCode.trim() : "";
      if (!ownerCode || ownerCode.length > 80) {
        return json({ error: "Введи личный секретный код владельца." }, 403);
      }
      const ownerAccess = await env.DB.prepare(
        "SELECT code_hash FROM owner_access WHERE id = 'owner' LIMIT 1"
      ).first();
      if (!ownerAccess || await sha256Hex(ownerCode) !== ownerAccess.code_hash) {
        return json({ error: "Неверный код владельца." }, 403);
      }

      const adminToken = await createAdminSession(env, member.id);
      const memberToken = await createMemberSession(env, member.id);
      return json({
        success: true,
        member: { id: member.id, name: member.name, avatar: member.avatar, role: member.role, telegramUrl: member.telegram_url },
        adminToken,
        memberToken
      });
    }

    if (url.pathname === "/api/admin/verify") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные сессии." }, 400); }
      try {
        const member = await verifyAdminToken(env, payload?.token);
        if (!member) return json({ isAdmin: false }, 401);
        return json({ isAdmin: true, isOwner: member.role === "owner", member: { id: member.id, name: member.name, role: member.role } });
      } catch {
        return json({ error: "Не удалось проверить права администратора." }, 500);
      }
    }


    if (url.pathname === "/api/albums") {
      if (request.method !== "GET") return json({ error: "Метод не поддерживается." }, 405);
      try {
        const member = await getRequestMember(env, request);
        return json(await getCommunityAlbums(env, member?.id || null));
      } catch {
        return json({ error: "Не удалось загрузить альбомы сообщества." }, 500);
      }
    }

    if (url.pathname === "/api/albums/create") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные альбома." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Создавать альбомы могут только администраторы." }, 403);
      const name = typeof payload?.name === "string" ? payload.name.trim().replace(/\\s+/gu, " ") : "";
      if (name.length < 1 || name.length > 48) return json({ error: "Название альбома должно содержать от 1 до 48 символов." }, 400);
      const nameKey = normalizeAdminName(name);
      const id = crypto.randomUUID();
      try {
        await env.DB.prepare(
          "INSERT INTO community_albums (id, name, name_key, created_by, created_at) VALUES (?, ?, ?, ?, ?)"
        ).bind(id, name, nameKey, admin.id, new Date().toISOString()).run();
        return json({ success: true, album: { id, name } }, 201);
      } catch (error) {
        if (/unique|constraint/i.test(String(error?.message || error))) return json({ error: "Альбом с таким названием уже существует." }, 409);
        return json({ error: "Не удалось создать альбом." }, 500);
      }
    }

    if (url.pathname === "/api/albums/delete") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные удаления альбома." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Удалять альбомы могут только администраторы." }, 403);
      const albumId = typeof payload?.albumId === "string" ? payload.albumId : "";
      const album = await env.DB.prepare("SELECT id FROM community_albums WHERE id = ?").bind(albumId).first();
      if (!album) return json({ error: "Альбом уже удалён." }, 404);
      try {
        const [mediaRows, pendingRows] = await Promise.all([
          env.DB.prepare("SELECT media_id FROM album_items WHERE album_id = ?").bind(albumId).all(),
          env.DB.prepare("SELECT id FROM album_upload_sessions WHERE album_id = ?").bind(albumId).all()
        ]);
        const mediaIds = [
          ...(mediaRows.results || []).map(row => row.media_id),
          ...(pendingRows.results || []).map(row => row.id)
        ];
        await env.DB.batch([
          env.DB.prepare("DELETE FROM reply_likes WHERE reply_id IN (SELECT id FROM comment_replies WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items WHERE album_id = ?)))").bind(albumId),
          env.DB.prepare("DELETE FROM comment_replies WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items WHERE album_id = ?))").bind(albumId),
          env.DB.prepare("DELETE FROM comment_likes WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items WHERE album_id = ?))").bind(albumId),
          env.DB.prepare("DELETE FROM album_item_likes WHERE item_id IN (SELECT id FROM album_items WHERE album_id = ?)").bind(albumId),
          env.DB.prepare("DELETE FROM album_item_comments WHERE item_id IN (SELECT id FROM album_items WHERE album_id = ?)").bind(albumId),
          env.DB.prepare("DELETE FROM album_items WHERE album_id = ?").bind(albumId),
          env.DB.prepare("DELETE FROM album_upload_sessions WHERE album_id = ?").bind(albumId),
          env.DB.prepare("DELETE FROM community_albums WHERE id = ?").bind(albumId)
        ]);
        await deleteMediaIds(env, mediaIds);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось удалить альбом." }, 500);
      }
    }

    if (url.pathname === "/api/albums/upload/start") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные загрузки альбома." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Добавлять файлы в альбомы могут только администраторы." }, 403);
      const albumId = typeof payload?.albumId === "string" ? payload.albumId : "";
      const album = await env.DB.prepare("SELECT id FROM community_albums WHERE id = ?").bind(albumId).first();
      if (!album) return json({ error: "Альбом не найден." }, 404);
      const fileName = cleanFileName(payload?.fileName);
      const mimeType = typeof payload?.mimeType === "string" ? payload.mimeType.toLowerCase() : "";
      const sizeBytes = Number(payload?.sizeBytes);
      const chunkSize = ALBUM_UPLOAD_CHUNK_SIZE;
      if (!ALLOWED_MEDIA_TYPES.has(mimeType)) return json({ error: "Формат файла не поддерживается. Используй JPG, PNG, GIF, WebP, MP4, WebM, MOV, MP3, WAV, OGG, AAC или FLAC." }, 400);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_ALBUM_UPLOAD_BYTES) return json({ error: "Файл должен быть не больше 100 МБ." }, 400);
      const expectedChunks = Math.ceil(sizeBytes / chunkSize);
      const caption = typeof payload?.caption === "string" ? payload.caption.trim().slice(0, 120) : "";
      const authorName = typeof payload?.authorName === "string" && payload.authorName.trim()
        ? payload.authorName.trim().slice(0, 48)
        : admin.name;
      const sourceLocalId = typeof payload?.sourceLocalId === "string" ? payload.sourceLocalId.slice(0, 100) : null;
      const requestedLikes = Number(payload?.likesCount);
      const likesCount = Number.isSafeInteger(requestedLikes) ? Math.min(100000, Math.max(0, requestedLikes)) : 0;
      const parsedDate = payload?.createdAt ? Date.parse(payload.createdAt) : NaN;
      const createdAt = Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : new Date().toISOString();
      const legacyComments = Array.isArray(payload?.legacyComments) ? payload.legacyComments.slice(0, 200).map(comment => ({
        author: typeof comment?.author === "string" ? comment.author.trim().slice(0, 48) : "Участник",
        body: typeof comment?.body === "string" ? comment.body.trim().slice(0, 180) : "",
        at: comment?.at || null
      })).filter(comment => comment.body) : [];
      if (sourceLocalId) {
        const existing = await env.DB.prepare("SELECT id FROM album_items WHERE album_id = ? AND source_local_id = ?").bind(albumId, sourceLocalId).first();
        if (existing) return json({ success: true, duplicate: true, itemId: existing.id });
      }
      const mediaId = crypto.randomUUID();
      try {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO media_files (id, uploader_id, file_name, mime_type, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
            .bind(mediaId, admin.id, fileName, mimeType, sizeBytes, new Date().toISOString()),
          env.DB.prepare(
            "INSERT INTO album_upload_sessions (id, album_id, uploader_id, expected_chunks, caption, author_name, created_at, likes_count, source_local_id, legacy_comments_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
          ).bind(mediaId, albumId, admin.id, expectedChunks, caption, authorName, createdAt, likesCount, sourceLocalId, JSON.stringify(legacyComments))
        ]);
        return json({ success: true, mediaId, chunkSize, expectedChunks });
      } catch {
        return json({ error: "Не удалось начать загрузку файла в альбом." }, 500);
      }
    }

    if (url.pathname === "/api/albums/upload/chunk") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные части файла." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Загружать файлы могут только администраторы." }, 403);
      const mediaId = typeof payload?.mediaId === "string" ? payload.mediaId : "";
      const chunkIndex = Number(payload?.chunkIndex);
      const data = typeof payload?.data === "string" ? payload.data : "";
      if (!mediaId || mediaId.length > 100 || !Number.isInteger(chunkIndex) || chunkIndex < 0 ||
          data.length < 4 || data.length > 1200000 || data.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
        return json({ error: "Часть файла повреждена или имеет неверный размер." }, 400);
      }
      const upload = await env.DB.prepare(
        "SELECT id, expected_chunks FROM album_upload_sessions WHERE id = ? AND uploader_id = ?"
      ).bind(mediaId, admin.id).first();
      if (!upload || chunkIndex >= Number(upload.expected_chunks)) return json({ error: "Сессия загрузки не найдена или истекла." }, 404);
      try {
        await env.DB.prepare(
          "INSERT OR REPLACE INTO media_file_chunks (media_id, chunk_index, data) VALUES (?, ?, ?)"
        ).bind(mediaId, chunkIndex, data).run();
        return json({ success: true, chunkIndex });
      } catch {
        return json({ error: "Не удалось сохранить часть файла." }, 500);
      }
    }

    if (url.pathname === "/api/albums/upload/finish") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные завершения загрузки." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Завершать загрузку могут только администраторы." }, 403);
      const mediaId = typeof payload?.mediaId === "string" ? payload.mediaId : "";
      const upload = await env.DB.prepare(
        "SELECT id, album_id, expected_chunks, caption, author_name, created_at, likes_count, source_local_id, legacy_comments_json " +
        "FROM album_upload_sessions WHERE id = ? AND uploader_id = ?"
      ).bind(mediaId, admin.id).first();
      if (!upload) return json({ error: "Сессия загрузки не найдена или истекла." }, 404);
      const [file, chunks] = await Promise.all([
        env.DB.prepare("SELECT size_bytes FROM media_files WHERE id = ? AND uploader_id = ?").bind(mediaId, admin.id).first(),
        env.DB.prepare("SELECT COUNT(*) AS count, SUM(LENGTH(data)) AS encoded_length, MAX(chunk_index) AS max_index FROM media_file_chunks WHERE media_id = ?").bind(mediaId).first()
      ]);
      if (!file || Number(chunks?.count || 0) !== Number(upload.expected_chunks) ||
          Number(chunks?.max_index) !== Number(upload.expected_chunks) - 1) {
        return json({ error: "Не все части файла загружены. Повтори загрузку." }, 400);
      }
      const finalChunk = await env.DB.prepare(
        "SELECT data FROM media_file_chunks WHERE media_id = ? AND chunk_index = ?"
      ).bind(mediaId, Number(upload.expected_chunks) - 1).first();
      const encodedLength = Number(chunks.encoded_length || 0);
      const padding = finalChunk?.data?.endsWith("==") ? 2 : finalChunk?.data?.endsWith("=") ? 1 : 0;
      const decodedLength = Math.floor(encodedLength * 3 / 4) - padding;
      if (decodedLength !== Number(file.size_bytes)) {
        return json({ error: "Размер сохранённого файла не совпадает с исходным." }, 400);
      }
      if (upload.source_local_id) {
        const existing = await env.DB.prepare(
          "SELECT id FROM album_items WHERE album_id = ? AND source_local_id = ?"
        ).bind(upload.album_id, upload.source_local_id).first();
        if (existing) {
          await env.DB.batch([
            env.DB.prepare("DELETE FROM album_upload_sessions WHERE id = ?").bind(mediaId),
            env.DB.prepare("DELETE FROM media_file_chunks WHERE media_id = ?").bind(mediaId),
            env.DB.prepare("DELETE FROM media_files WHERE id = ?").bind(mediaId)
          ]);
          return json({ success: true, duplicate: true, itemId: existing.id });
        }
      }
      let legacyComments = [];
      try { legacyComments = JSON.parse(upload.legacy_comments_json || "[]"); } catch { legacyComments = []; }
      const itemId = crypto.randomUUID();
      const statements = [
        env.DB.prepare(
          "INSERT INTO album_items (id, album_id, media_id, caption, author_name, created_at, likes_count, source_local_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(itemId, upload.album_id, mediaId, upload.caption, upload.author_name, upload.created_at, Number(upload.likes_count || 0), upload.source_local_id)
      ];
      legacyComments.forEach(comment => {
        const parsed = comment.at ? Date.parse(comment.at) : NaN;
        const commentDate = Number.isFinite(parsed) ? new Date(parsed).toISOString() : upload.created_at;
        statements.push(env.DB.prepare(
          "INSERT INTO album_item_comments (id, item_id, author_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(crypto.randomUUID(), itemId, admin.id, comment.author || "Участник", comment.body, commentDate));
      });
      statements.push(env.DB.prepare("DELETE FROM album_upload_sessions WHERE id = ?").bind(mediaId));
      try {
        await env.DB.batch(statements);
        return json({ success: true, itemId, mediaId });
      } catch {
        return json({ error: "Не удалось завершить загрузку или сохранить запись в альбоме." }, 500);
      }
    }

    if (url.pathname === "/api/albums/upload/cancel") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные отмены загрузки." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Отменять загрузку могут только администраторы." }, 403);
      const mediaId = typeof payload?.mediaId === "string" ? payload.mediaId : "";
      const upload = await env.DB.prepare(
        "SELECT id FROM album_upload_sessions WHERE id = ? AND uploader_id = ?"
      ).bind(mediaId, admin.id).first();
      if (!upload) return json({ success: true, deleted: false });
      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM album_upload_sessions WHERE id = ?").bind(mediaId),
          env.DB.prepare("DELETE FROM media_file_chunks WHERE media_id = ?").bind(mediaId),
          env.DB.prepare("DELETE FROM media_files WHERE id = ? AND uploader_id = ?").bind(mediaId, admin.id)
        ]);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось отменить незавершённую загрузку." }, 500);
      }
    }

    if (url.pathname === "/api/albums/item/delete") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные удаления файла." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Удалять файлы могут только администраторы." }, 403);
      const itemId = typeof payload?.itemId === "string" ? payload.itemId : "";
      const item = await env.DB.prepare("SELECT media_id FROM album_items WHERE id = ?").bind(itemId).first();
      if (!item) return json({ error: "Файл уже удалён." }, 404);
      try {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM reply_likes WHERE reply_id IN (SELECT id FROM comment_replies WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id = ?))").bind(itemId),
          env.DB.prepare("DELETE FROM comment_replies WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id = ?)").bind(itemId),
          env.DB.prepare("DELETE FROM comment_likes WHERE comment_id IN (SELECT id FROM album_item_comments WHERE item_id = ?)").bind(itemId),
          env.DB.prepare("DELETE FROM album_item_likes WHERE item_id = ?").bind(itemId),
          env.DB.prepare("DELETE FROM album_item_comments WHERE item_id = ?").bind(itemId),
          env.DB.prepare("DELETE FROM album_items WHERE id = ?").bind(itemId)
        ]);
        await deleteMediaIds(env, [item.media_id]);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось удалить файл из альбома." }, 500);
      }
    }

    if (url.pathname === "/api/albums/item/like") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные лайка." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы ставить лайки, сначала вступи в сообщество." }, 401);
      const itemId = typeof payload?.itemId === "string" ? payload.itemId : "";
      const item = await env.DB.prepare("SELECT id FROM album_items WHERE id = ?").bind(itemId).first();
      if (!item) return json({ error: "Файл уже удалён." }, 404);
      try {
        const existing = await env.DB.prepare("SELECT item_id FROM album_item_likes WHERE item_id = ? AND member_id = ?").bind(itemId, member.id).first();
        let liked;
        if (existing) {
          const removed = await env.DB.prepare("DELETE FROM album_item_likes WHERE item_id = ? AND member_id = ?").bind(itemId, member.id).run();
          if (removed.meta?.changes) await env.DB.prepare("UPDATE album_items SET likes_count = MAX(0, likes_count - 1) WHERE id = ?").bind(itemId).run();
          liked = false;
        } else {
          const inserted = await env.DB.prepare("INSERT OR IGNORE INTO album_item_likes (item_id, member_id, created_at) VALUES (?, ?, ?)").bind(itemId, member.id, new Date().toISOString()).run();
          if (inserted.meta?.changes) await env.DB.prepare("UPDATE album_items SET likes_count = likes_count + 1 WHERE id = ?").bind(itemId).run();
          liked = true;
        }
        const updated = await env.DB.prepare("SELECT likes_count FROM album_items WHERE id = ?").bind(itemId).first();
        return json({ success: true, liked, likesCount: Number(updated?.likes_count || 0) });
      } catch {
        return json({ error: "Не удалось сохранить лайк." }, 500);
      }
    }

    if (url.pathname === "/api/albums/item/comment") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные комментария." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы комментировать, сначала вступи в сообщество." }, 401);
      const itemId = typeof payload?.itemId === "string" ? payload.itemId : "";
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";
      if (!itemId || itemId.length > 100 || !body || body.length > 180) return json({ error: "Комментарий должен содержать от 1 до 180 символов." }, 400);
      const exists = await env.DB.prepare("SELECT id FROM album_items WHERE id = ?").bind(itemId).first();
      if (!exists) return json({ error: "Файл уже удалён." }, 404);
      try {
        const id = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        await env.DB.prepare(
          "INSERT INTO album_item_comments (id, item_id, author_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(id, itemId, member.id, member.name, body, createdAt).run();
        return json({ success: true, comment: { id, author: member.name, body, at: createdAt } }, 201);
      } catch {
        return json({ error: "Не удалось сохранить комментарий." }, 500);
      }
    }

    if (url.pathname === "/api/albums/item/comment/like") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные лайка." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы ставить лайки, сначала вступи в сообщество." }, 401);
      const commentId = typeof payload?.commentId === "string" ? payload.commentId : "";
      if (!commentId || commentId.length > 100) return json({ error: "Комментарий не найден." }, 400);
      const comment = await env.DB.prepare("SELECT id FROM album_item_comments WHERE id = ?").bind(commentId).first();
      if (!comment) return json({ error: "Комментарий уже удалён." }, 404);
      try {
        const existing = await env.DB.prepare(
          "SELECT comment_id FROM comment_likes WHERE comment_id = ? AND member_id = ?"
        ).bind(commentId, member.id).first();
        let liked;
        if (existing) {
          await env.DB.prepare("DELETE FROM comment_likes WHERE comment_id = ? AND member_id = ?").bind(commentId, member.id).run();
          liked = false;
        } else {
          const inserted = await env.DB.prepare(
            "INSERT OR IGNORE INTO comment_likes (comment_id, member_id, created_at) VALUES (?, ?, ?)"
          ).bind(commentId, member.id, new Date().toISOString()).run();
          liked = Number(inserted.meta?.changes || 0) > 0;
        }
        const updated = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM comment_likes WHERE comment_id = ?"
        ).bind(commentId).first();
        return json({ success: true, liked, likesCount: Number(updated?.count || 0) });
      } catch {
        return json({ error: "Не удалось сохранить лайк комментария." }, 500);
      }
    }

    if (url.pathname === "/api/albums/item/comment/reply") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные ответа." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы отвечать, сначала вступи в сообщество." }, 401);
      const commentId = typeof payload?.commentId === "string" ? payload.commentId : "";
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";
      if (!commentId || commentId.length > 100) return json({ error: "Комментарий не найден." }, 400);
      if (!body || body.length > 500) return json({ error: "Ответ должен содержать от 1 до 500 символов." }, 400);
      const comment = await env.DB.prepare("SELECT id FROM album_item_comments WHERE id = ?").bind(commentId).first();
      if (!comment) return json({ error: "Комментарий уже удалён." }, 404);
      const parentReplyId = typeof payload?.parentReplyId === "string" ? payload.parentReplyId : null;
      if (parentReplyId && parentReplyId.length > 100) return json({ error: "Ответ не найден." }, 400);
      if (parentReplyId) {
        const parent = await env.DB.prepare("SELECT id, comment_id FROM comment_replies WHERE id = ?").bind(parentReplyId).first();
        if (!parent || parent.comment_id !== commentId) return json({ error: "Ответ уже удалён или относится к другому комментарию." }, 404);
      }
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.DB.prepare(
          "INSERT INTO comment_replies (id, comment_id, parent_reply_id, author_id, author_name, body, created_at, likes_count) VALUES (?, ?, ?, ?, ?, ?, ?, 0)"
        ).bind(id, commentId, parentReplyId, member.id, member.name, body, createdAt).run();
        return json({
          success: true,
          reply: {
            id, commentId, parentReplyId, authorId: member.id, authorName: member.name, body,
            createdAt, likesCount: 0, likedByMe: false, replies: []
          }
        }, 201);
      } catch {
        return json({ error: "Не удалось сохранить ответ." }, 500);
      }
    }

    if (url.pathname === "/api/albums/item/comment/delete") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные удаления комментария." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Удалять комментарии могут только администраторы." }, 403);
      const commentId = typeof payload?.commentId === "string" ? payload.commentId : "";
      if (!commentId || commentId.length > 100) return json({ error: "Комментарий не найден." }, 400);
      try {
        const comment = await env.DB.prepare("SELECT id FROM album_item_comments WHERE id = ?").bind(commentId).first();
        if (!comment) return json({ error: "Комментарий уже удалён." }, 404);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM reply_likes WHERE reply_id IN (SELECT id FROM comment_replies WHERE comment_id = ?)").bind(commentId),
          env.DB.prepare("DELETE FROM comment_replies WHERE comment_id = ?").bind(commentId),
          env.DB.prepare("DELETE FROM comment_likes WHERE comment_id = ?").bind(commentId),
          env.DB.prepare("DELETE FROM album_item_comments WHERE id = ?").bind(commentId)
        ]);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось удалить комментарий." }, 500);
      }
    }

    if (url.pathname === "/api/media/upload") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные файла." }, 400); }
      const member = await getRequestMember(env, request);
      if (!member) return json({ error: "Чтобы прикреплять файлы, сначала вступи в сообщество." }, 401);
      try {
        const media = await insertMediaFile(env, member.id, payload);
        return json({ success: true, media }, 201);
      } catch (error) {
        return json({ error: error.message || "Не удалось сохранить файл." }, 400);
      }
    }

    if (url.pathname.startsWith("/api/media/")) {
      if (request.method !== "GET") return json({ error: "Метод не поддерживается." }, 405);
      const mediaId = url.pathname.slice("/api/media/".length);
      if (!mediaId || mediaId.length > 100) return json({ error: "Файл не найден." }, 404);
      try {
        const metadata = await env.DB.prepare(
          "SELECT mf.id, mf.file_name, mf.mime_type FROM media_files mf WHERE mf.id = ? AND (EXISTS (SELECT 1 FROM post_attachments pa WHERE pa.media_id = mf.id) OR EXISTS (SELECT 1 FROM comment_attachments ca WHERE ca.media_id = mf.id) OR EXISTS (SELECT 1 FROM album_items ai WHERE ai.media_id = mf.id))"
        ).bind(mediaId).first();
        if (!metadata) return json({ error: "Файл не найден." }, 404);
        const chunks = await env.DB.prepare(
          "SELECT data FROM media_file_chunks WHERE media_id = ? ORDER BY chunk_index ASC"
        ).bind(mediaId).all();
        const encoded = (chunks.results || []).map(row => row.data).join("");
        if (!encoded) return json({ error: "Содержимое файла не найдено." }, 404);
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const safeName = encodeURIComponent(metadata.file_name).replace(/['()]/g, escape);
        return new Response(bytes, {
          headers: {
            "Content-Type": metadata.mime_type,
            "Content-Length": String(bytes.length),
            "Content-Disposition": "inline; filename*=UTF-8''" + safeName,
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff"
          }
        });
      } catch {
        return json({ error: "Не удалось загрузить файл." }, 500);
      }
    }

    if (url.pathname === "/api/posts") {
      if (request.method !== "GET") return json({ error: "Метод не поддерживается." }, 405);
      try {
        const member = await getRequestMember(env, request);
        return json(await getWallPosts(env, member?.id || null));
      } catch {
        return json({ error: "Не удалось загрузить записи сообщества." }, 500);
      }
    }

    if (url.pathname === "/api/posts/view") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные просмотра." }, 400); }
      const postId = typeof payload?.postId === "string" ? payload.postId : "";
      const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
      if (!postId || postId.length > 100) return json({ error: "Публикация не найдена." }, 400);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) {
        return json({ error: "Не удалось определить сессию просмотра." }, 400);
      }
      const post = await env.DB.prepare("SELECT id FROM community_posts WHERE id = ?").bind(postId).first();
      if (!post) return json({ error: "Публикация не найдена." }, 404);
      try {
        const inserted = await env.DB.prepare(
          "INSERT OR IGNORE INTO post_views (post_id, session_id, created_at) VALUES (?, ?, ?)"
        ).bind(postId, sessionId, new Date().toISOString()).run();
        const counted = Number(inserted.meta?.changes || 0) > 0;
        if (counted) {
          await env.DB.prepare("UPDATE community_posts SET views_count = views_count + 1 WHERE id = ?").bind(postId).run();
        }
        const updated = await env.DB.prepare("SELECT views_count FROM community_posts WHERE id = ?").bind(postId).first();
        return json({ success: true, counted, viewsCount: Number(updated?.views_count || 0) });
      } catch {
        return json({ error: "Не удалось сохранить просмотр." }, 500);
      }
    }

    if (url.pathname === "/api/posts/create") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные публикации." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Публиковать могут только вошедшие администраторы." }, 403);
      const kind = payload?.kind === "ideas" ? "ideas" : payload?.kind === "entries" ? "entries" : null;
      const message = typeof payload?.message === "string" ? payload.message.trim() : "";
      if (!kind) return json({ error: "Выбери тип публикации." }, 400);
      if (message.length > 5000) return json({ error: "Текст публикации не должен превышать 5000 символов." }, 400);
      let mediaIds = [];
      try { mediaIds = await validateOwnedMedia(env, payload?.mediaIds || [], admin.id); }
      catch (error) { return json({ error: error.message }, 400); }
      if (!message && !mediaIds.length) return json({ error: "Добавь текст или прикрепи файл." }, 400);
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO community_posts (id, author_id, author_name, kind, message, created_at, likes_count) VALUES (?, ?, ?, ?, ?, ?, 0)"
          ).bind(id, admin.id, admin.name, kind, message, createdAt),
          env.DB.prepare("UPDATE site_counters SET value = value + 1 WHERE key = ?").bind(kind)
        ]);
        await addPostAttachments(env, id, mediaIds);
        return json({
          success: true,
          post: {
            id,
            authorName: admin.name,
            kind,
            message,
            createdAt,
            likesCount: 0,
            likedByMe: false,
            viewsCount: 0,
            attachments: [],
            comments: []
          },
          stats: await getStats(env)
        }, 201);
      } catch {
        return json({ error: "Не удалось сохранить публикацию." }, 500);
      }
    }

    if (url.pathname === "/api/posts/comment") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные комментария." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы комментировать, сначала вступи в сообщество." }, 401);
      const postId = typeof payload?.postId === "string" ? payload.postId : "";
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";
      if (!postId || postId.length > 100) return json({ error: "Запись не найдена." }, 400);
      if (body.length > 500) return json({ error: "Комментарий не должен превышать 500 символов." }, 400);
      const post = await env.DB.prepare("SELECT id FROM community_posts WHERE id = ?").bind(postId).first();
      if (!post) return json({ error: "Эта запись уже удалена." }, 404);
      let mediaIds = [];
      try { mediaIds = await validateOwnedMedia(env, payload?.mediaIds || [], member.id); }
      catch (error) { return json({ error: error.message }, 400); }
      if (!body && !mediaIds.length) return json({ error: "Напиши комментарий или прикрепи файл." }, 400);
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.DB.prepare(
          "INSERT INTO post_comments (id, post_id, author_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(id, postId, member.id, member.name, body, createdAt).run();
        await addCommentAttachments(env, id, mediaIds);
        return json({ success: true, comment: { id, authorName: member.name, body, createdAt, attachments: [], replies: [] } }, 201);
      } catch {
        return json({ error: "Не удалось сохранить комментарий." }, 500);
      }
    }

    if (url.pathname === "/api/posts/comment/reply") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные ответа." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы отвечать, сначала вступи в сообщество." }, 401);
      const commentId = typeof payload?.commentId === "string" ? payload.commentId : "";
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";
      if (!commentId || commentId.length > 100) return json({ error: "Комментарий не найден." }, 400);
      if (!body || body.length > 500) return json({ error: "Ответ должен содержать от 1 до 500 символов." }, 400);
      const comment = await env.DB.prepare("SELECT id FROM post_comments WHERE id = ?").bind(commentId).first();
      if (!comment) return json({ error: "Комментарий уже удалён." }, 404);
      const parentReplyId = typeof payload?.parentReplyId === "string" ? payload.parentReplyId : null;
      if (parentReplyId && parentReplyId.length > 100) return json({ error: "Ответ не найден." }, 400);
      if (parentReplyId) {
        const parent = await env.DB.prepare("SELECT id, comment_id FROM comment_replies WHERE id = ?").bind(parentReplyId).first();
        if (!parent || parent.comment_id !== commentId) return json({ error: "Ответ уже удалён или относится к другому комментарию." }, 404);
      }
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.DB.prepare(
          "INSERT INTO comment_replies (id, comment_id, parent_reply_id, author_id, author_name, body, created_at, likes_count) VALUES (?, ?, ?, ?, ?, ?, ?, 0)"
        ).bind(id, commentId, parentReplyId, member.id, member.name, body, createdAt).run();
        return json({ success: true, reply: { id, commentId, parentReplyId, authorName: member.name, body, createdAt, likesCount: 0, likedByMe: false, replies: [] } }, 201);
      } catch {
        return json({ error: "Не удалось сохранить ответ." }, 500);
      }
    }

    if (url.pathname === "/api/posts/comment/like") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные лайка." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы ставить лайки, сначала вступи в сообщество." }, 401);
      const commentId = typeof payload?.commentId === "string" ? payload.commentId : "";
      const comment = await env.DB.prepare("SELECT id FROM post_comments WHERE id = ?").bind(commentId).first();
      if (!comment) return json({ error: "Комментарий уже удалён." }, 404);
      try {
        const existing = await env.DB.prepare("SELECT comment_id FROM comment_likes WHERE comment_id = ? AND member_id = ?").bind(commentId, member.id).first();
        let liked;
        if (existing) {
          const removed = await env.DB.prepare("DELETE FROM comment_likes WHERE comment_id = ? AND member_id = ?").bind(commentId, member.id).run();
          if (removed.meta?.changes) await env.DB.prepare("UPDATE post_comments SET likes_count = MAX(0, likes_count - 1) WHERE id = ?").bind(commentId).run();
          liked = false;
        } else {
          const inserted = await env.DB.prepare("INSERT OR IGNORE INTO comment_likes (comment_id, member_id, created_at) VALUES (?, ?, ?)").bind(commentId, member.id, new Date().toISOString()).run();
          if (inserted.meta?.changes) await env.DB.prepare("UPDATE post_comments SET likes_count = likes_count + 1 WHERE id = ?").bind(commentId).run();
          liked = true;
        }
        const updated = await env.DB.prepare("SELECT likes_count FROM post_comments WHERE id = ?").bind(commentId).first();
        return json({ success: true, liked, likesCount: Number(updated?.likes_count || 0) });
      } catch {
        return json({ error: "Не удалось сохранить лайк." }, 500);
      }
    }

    if (url.pathname === "/api/posts/reply/like") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные лайка." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы ставить лайки, сначала вступи в сообщество." }, 401);
      const replyId = typeof payload?.replyId === "string" ? payload.replyId : "";
      const reply = await env.DB.prepare("SELECT id FROM comment_replies WHERE id = ?").bind(replyId).first();
      if (!reply) return json({ error: "Ответ уже удалён." }, 404);
      try {
        const existing = await env.DB.prepare("SELECT reply_id FROM reply_likes WHERE reply_id = ? AND member_id = ?").bind(replyId, member.id).first();
        let liked;
        if (existing) {
          const removed = await env.DB.prepare("DELETE FROM reply_likes WHERE reply_id = ? AND member_id = ?").bind(replyId, member.id).run();
          if (removed.meta?.changes) await env.DB.prepare("UPDATE comment_replies SET likes_count = MAX(0, likes_count - 1) WHERE id = ?").bind(replyId).run();
          liked = false;
        } else {
          const inserted = await env.DB.prepare("INSERT OR IGNORE INTO reply_likes (reply_id, member_id, created_at) VALUES (?, ?, ?)").bind(replyId, member.id, new Date().toISOString()).run();
          if (inserted.meta?.changes) await env.DB.prepare("UPDATE comment_replies SET likes_count = likes_count + 1 WHERE id = ?").bind(replyId).run();
          liked = true;
        }
        const updated = await env.DB.prepare("SELECT likes_count FROM comment_replies WHERE id = ?").bind(replyId).first();
        return json({ success: true, liked, likesCount: Number(updated?.likes_count || 0) });
      } catch {
        return json({ error: "Не удалось сохранить лайк." }, 500);
      }
    }

    if (url.pathname === "/api/posts/like") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные лайка." }, 400); }
      const member = await getRequestMember(env, request, payload?.token);
      if (!member) return json({ error: "Чтобы ставить лайки, сначала вступи в сообщество." }, 401);
      const postId = typeof payload?.postId === "string" ? payload.postId : "";
      if (!postId || postId.length > 100) return json({ error: "Запись не найдена." }, 400);
      const post = await env.DB.prepare("SELECT id FROM community_posts WHERE id = ?").bind(postId).first();
      if (!post) return json({ error: "Эта запись уже удалена." }, 404);
      try {
        const existing = await env.DB.prepare(
          "SELECT post_id FROM post_likes WHERE post_id = ? AND member_id = ?"
        ).bind(postId, member.id).first();
        let liked;
        if (existing) {
          await env.DB.batch([
            env.DB.prepare("DELETE FROM post_likes WHERE post_id = ? AND member_id = ?").bind(postId, member.id),
            env.DB.prepare("UPDATE community_posts SET likes_count = MAX(0, likes_count - 1) WHERE id = ?").bind(postId)
          ]);
          liked = false;
        } else {
          const inserted = await env.DB.prepare(
            "INSERT OR IGNORE INTO post_likes (post_id, member_id, created_at) VALUES (?, ?, ?)"
          ).bind(postId, member.id, new Date().toISOString()).run();
          if (inserted.meta?.changes) {
            await env.DB.prepare("UPDATE community_posts SET likes_count = likes_count + 1 WHERE id = ?").bind(postId).run();
          }
          liked = true;
        }
        const updated = await env.DB.prepare("SELECT likes_count FROM community_posts WHERE id = ?").bind(postId).first();
        return json({ success: true, liked, likesCount: Number(updated?.likes_count || 0) });
      } catch {
        return json({ error: "Не удалось сохранить лайк." }, 500);
      }
    }

    if (url.pathname === "/api/posts/delete") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные удаления." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Удалять записи могут только администраторы." }, 403);
      const postId = typeof payload?.postId === "string" ? payload.postId : "";
      if (!postId || postId.length > 100) return json({ error: "Запись не найдена." }, 400);
      const post = await env.DB.prepare("SELECT kind FROM community_posts WHERE id = ?").bind(postId).first();
      if (!post) return json({ error: "Эта запись уже удалена." }, 404);
      try {
        const postFiles = await env.DB.prepare("SELECT media_id FROM post_attachments WHERE post_id = ?").bind(postId).all();
        const commentFiles = await env.DB.prepare("SELECT media_id FROM comment_attachments WHERE comment_id IN (SELECT id FROM post_comments WHERE post_id = ?)").bind(postId).all();
        const mediaIds = [...(postFiles.results || []), ...(commentFiles.results || [])].map(row => row.media_id);
        await env.DB.batch([
          env.DB.prepare("DELETE FROM reply_likes WHERE reply_id IN (SELECT id FROM comment_replies WHERE comment_id IN (SELECT id FROM post_comments WHERE post_id = ?))").bind(postId),
          env.DB.prepare("DELETE FROM comment_replies WHERE comment_id IN (SELECT id FROM post_comments WHERE post_id = ?)").bind(postId),
          env.DB.prepare("DELETE FROM comment_likes WHERE comment_id IN (SELECT id FROM post_comments WHERE post_id = ?)").bind(postId),
          env.DB.prepare("DELETE FROM comment_attachments WHERE comment_id IN (SELECT id FROM post_comments WHERE post_id = ?)").bind(postId),
          env.DB.prepare("DELETE FROM post_attachments WHERE post_id = ?").bind(postId),
          env.DB.prepare("DELETE FROM post_comments WHERE post_id = ?").bind(postId),
          env.DB.prepare("DELETE FROM post_likes WHERE post_id = ?").bind(postId),
          env.DB.prepare("DELETE FROM community_posts WHERE id = ?").bind(postId),
          env.DB.prepare("UPDATE site_counters SET value = MAX(0, value - 1) WHERE key = ?").bind(post.kind)
        ]);
        await deleteMediaIds(env, mediaIds);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось удалить запись." }, 500);
      }
    }

    if (url.pathname === "/api/posts/comment/delete") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные удаления комментария." }, 400); }
      const admin = await verifyAdminToken(env, payload?.token);
      if (!admin) return json({ error: "Удалять комментарии могут только администраторы." }, 403);
      const commentId = typeof payload?.commentId === "string" ? payload.commentId : "";
      if (!commentId || commentId.length > 100) return json({ error: "Комментарий не найден." }, 400);
      try {
        const fileRows = await env.DB.prepare("SELECT media_id FROM comment_attachments WHERE comment_id = ?").bind(commentId).all();
        const replyRows = await env.DB.prepare("SELECT id FROM comment_replies WHERE comment_id = ?").bind(commentId).all();
        await env.DB.batch([
          env.DB.prepare("DELETE FROM reply_likes WHERE reply_id IN (SELECT id FROM comment_replies WHERE comment_id = ?)").bind(commentId),
          env.DB.prepare("DELETE FROM comment_replies WHERE comment_id = ?").bind(commentId),
          env.DB.prepare("DELETE FROM comment_likes WHERE comment_id = ?").bind(commentId),
          env.DB.prepare("DELETE FROM comment_attachments WHERE comment_id = ?").bind(commentId),
          env.DB.prepare("DELETE FROM post_comments WHERE id = ?").bind(commentId)
        ]);
        const mediaIds = (fileRows.results || []).map(row => row.media_id);
        await deleteMediaIds(env, mediaIds);
        return json({ success: true, deleted: true });
      } catch {
        return json({ error: "Не удалось удалить комментарий." }, 500);
      }
    }

    if (url.pathname === "/api/stats") {
      if (request.method !== "GET") return json({ error: "Метод не поддерживается." }, 405);
      try { return json(await getStats(env)); }
      catch { return json({ error: "Не удалось загрузить счётчики." }, 500); }
    }

    if (url.pathname === "/api/stats/increment") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные счётчика." }, 400); }
      const member = await verifyAdminToken(env, payload?.token);
      if (!member) return json({ error: "Публиковать могут только вошедшие администраторы." }, 403);
      const kind = payload?.kind;
      if (!["entries", "ideas"].includes(kind)) return json({ error: "Неизвестный тип публикации." }, 400);
      const amount = Number.isInteger(payload?.amount) ? payload.amount : 1;
      if (amount < 1 || amount > 50) return json({ error: "Недопустимое количество публикаций." }, 400);
      try {
        await env.DB.prepare("UPDATE site_counters SET value = value + ? WHERE key = ?").bind(amount, kind).run();
        return json({ success: true, stats: await getStats(env) });
      } catch {
        return json({ error: "Не удалось обновить счётчик." }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
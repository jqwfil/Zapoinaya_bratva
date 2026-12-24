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
      "SELECT id, name, created_at, avatar, role, telegram_url FROM members ORDER BY CASE WHEN role = 'owner' THEN 0 WHEN role = 'admin' THEN 1 ELSE 2 END, created_at DESC LIMIT 200"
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
      telegramUrl: member.telegram_url || null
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
  return await env.DB.prepare(
    "SELECT m.id, m.name, m.role FROM admin_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.role IN ('admin', 'owner') LIMIT 1"
  ).bind(tokenHash, new Date().toISOString()).first();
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

async function getWallPosts(env, memberId = null) {
  const postsResult = await env.DB.prepare(
    "SELECT id, author_name, kind, message, created_at, likes_count FROM community_posts ORDER BY created_at DESC LIMIT 100"
  ).all();
  const posts = postsResult.results || [];
  if (!posts.length) return { posts: [] };

  const ids = posts.map(post => post.id);
  const placeholders = ids.map(() => "?").join(",");
  const commentsResult = await env.DB.prepare(
    "SELECT id, post_id, author_name, body, created_at FROM post_comments WHERE post_id IN (" + placeholders + ") ORDER BY created_at ASC LIMIT 1000"
  ).bind(...ids).all();
  const likedIds = new Set();
  if (memberId) {
    const likesResult = await env.DB.prepare(
      "SELECT post_id FROM post_likes WHERE member_id = ? AND post_id IN (" + placeholders + ")"
    ).bind(memberId, ...ids).all();
    (likesResult.results || []).forEach(row => likedIds.add(row.post_id));
  }
  const commentsByPost = new Map();
  (commentsResult.results || []).forEach(comment => {
    if (!commentsByPost.has(comment.post_id)) commentsByPost.set(comment.post_id, []);
    commentsByPost.get(comment.post_id).push({
      id: comment.id,
      authorName: comment.author_name,
      body: comment.body,
      createdAt: comment.created_at
    });
  });
  return {
    posts: posts.map(post => ({
      id: post.id,
      authorName: post.author_name,
      kind: post.kind,
      message: post.message,
      createdAt: post.created_at,
      likesCount: Number(post.likes_count || 0),
      likedByMe: likedIds.has(post.id),
      comments: commentsByPost.get(post.id) || []
    }))
  };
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
          "SELECT id, name, role, telegram_url FROM members WHERE id = ? LIMIT 1"
        ).bind(memberId).first();
        if (!member) return json({ member: null }, 404);
        return json({
          member: {
            id: member.id,
            name: member.name,
            role: member.role,
            isAdmin: member.role === "admin" || member.role === "owner",
            isOwner: member.role === "owner",
            telegramUrl: member.telegram_url || null
          }
        });
      } catch {
        return json({ error: "Не удалось проверить сохранённый профиль." }, 500);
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
        const adminIds = {
          "готтэй ненормисов": "admin-gotteya",
          "оникс котова": "admin-onyx"
        };
        const adminId = adminIds[nameKey] || null;
        let role = "member";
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
          await env.DB.prepare(
            "INSERT INTO members (id, name, name_key, avatar, role, telegram_url) VALUES (?, ?, ?, ?, ?, ?)"
          ).bind(id, name, nameKey, avatar, role, telegramUrl).run();
        } catch (error) {
          const message = String(error?.message || error);
          if (/unique|constraint/i.test(message)) {
            return json({ error: "Это имя уже занято. Для входа в существующий профиль используй ту же ссылку на Telegram-канал." }, 409);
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
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE community_posts SET likes_count = MAX(0, likes_count - (SELECT COUNT(*) FROM post_likes WHERE post_id = community_posts.id AND member_id = ?)) WHERE id IN (SELECT post_id FROM post_likes WHERE member_id = ?)"
          ).bind(targetId, targetId),
          env.DB.prepare("DELETE FROM post_likes WHERE member_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM member_sessions WHERE member_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM admin_sessions WHERE member_id = ?").bind(targetId),
          env.DB.prepare("DELETE FROM members WHERE id = ?").bind(targetId)
        ]);
        return json({ success: true, removed: true, memberId: targetId, name: target.name });
      } catch {
        return json({ error: "Не удалось исключить участника." }, 500);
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
      const adminIds = {
        "готтэй ненормисов": "admin-gotteya",
        "оникс котова": "admin-onyx"
      };
      const memberId = adminIds[nameKey];
      const telegramUrl = normalizeTelegramUrl(payload?.telegramUrl);
      if (!memberId || !telegramUrl) {
        return json({ error: "Укажи имя администратора и ссылку на его Telegram-канал." }, 400);
      }

      const member = await env.DB.prepare(
        "SELECT id, name, avatar, telegram_url, role FROM members WHERE id = ? AND role IN ('admin', 'owner') LIMIT 1"
      ).bind(memberId).first();
      if (!member) return json({ error: "Профиль администратора ещё не зарегистрирован. Зарегистрируй его через форму вступления." }, 404);
      if (!member.telegram_url || member.telegram_url !== telegramUrl) {
        return json({ error: "Ссылка не совпадает со ссылкой, сохранённой в профиле администратора." }, 403);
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

    if (url.pathname === "/api/posts") {
      if (request.method !== "GET") return json({ error: "Метод не поддерживается." }, 405);
      try {
        const member = await getRequestMember(env, request);
        return json(await getWallPosts(env, member?.id || null));
      } catch {
        return json({ error: "Не удалось загрузить записи сообщества." }, 500);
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
      if (!message || message.length > 5000) return json({ error: "Текст публикации должен содержать от 1 до 5000 символов." }, 400);
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO community_posts (id, author_id, author_name, kind, message, created_at, likes_count) VALUES (?, ?, ?, ?, ?, ?, 0)"
          ).bind(id, admin.id, admin.name, kind, message, createdAt),
          env.DB.prepare("UPDATE site_counters SET value = value + 1 WHERE key = ?").bind(kind)
        ]);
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
      if (!body || body.length > 500) return json({ error: "Комментарий должен содержать от 1 до 500 символов." }, 400);
      const post = await env.DB.prepare("SELECT id FROM community_posts WHERE id = ?").bind(postId).first();
      if (!post) return json({ error: "Эта запись уже удалена." }, 404);
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      try {
        await env.DB.prepare(
          "INSERT INTO post_comments (id, post_id, author_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(id, postId, member.id, member.name, body, createdAt).run();
        return json({ success: true, comment: { id, authorName: member.name, body, createdAt } }, 201);
      } catch {
        return json({ error: "Не удалось сохранить комментарий." }, 500);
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
        await env.DB.batch([
          env.DB.prepare("DELETE FROM post_comments WHERE post_id = ?").bind(postId),
          env.DB.prepare("DELETE FROM post_likes WHERE post_id = ?").bind(postId),
          env.DB.prepare("DELETE FROM community_posts WHERE id = ?").bind(postId),
          env.DB.prepare("UPDATE site_counters SET value = MAX(0, value - 1) WHERE key = ?").bind(post.kind)
        ]);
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
        const result = await env.DB.prepare("DELETE FROM post_comments WHERE id = ?").bind(commentId).run();
        if (!result.meta?.changes) return json({ error: "Комментарий уже удалён." }, 404);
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
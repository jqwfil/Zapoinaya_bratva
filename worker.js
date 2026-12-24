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
      "SELECT id, name, created_at, avatar, role, telegram_url FROM members ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at DESC LIMIT 200"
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
      isAdmin: member.role === "admin",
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
    "SELECT m.id, m.name FROM admin_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.role = 'admin' LIMIT 1"
  ).bind(tokenHash, new Date().toISOString()).first();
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
            isAdmin: member.role === "admin",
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
          role = "admin";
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

        const adminToken = role === "admin" ? await createAdminSession(env, id) : null;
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
        "SELECT id, name, avatar, telegram_url FROM members WHERE id = ? AND role = 'admin' LIMIT 1"
      ).bind(memberId).first();
      if (!member) return json({ error: "Профиль администратора ещё не зарегистрирован. Зарегистрируй его через форму вступления." }, 404);
      if (!member.telegram_url || member.telegram_url !== telegramUrl) {
        return json({ error: "Ссылка не совпадает со ссылкой, сохранённой в профиле администратора." }, 403);
      }

      const adminToken = await createAdminSession(env, member.id);
      const memberToken = await createMemberSession(env, member.id);
      return json({
        success: true,
        member: { id: member.id, name: member.name, avatar: member.avatar, role: "admin", telegramUrl: member.telegram_url },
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
        return json({ isAdmin: true, member: { id: member.id, name: member.name } });
      } catch {
        return json({ error: "Не удалось проверить права администратора." }, 500);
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
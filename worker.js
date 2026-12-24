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

async function getMembers(env) {
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, created_at, avatar, role FROM members ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, created_at DESC LIMIT 200"
    ).all(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM members").first()
  ]);
  return {
    members: (rows.results || []).map(member => ({ ...member, isAdmin: member.role === "admin" })),
    count: Number(total?.count || 0)
  };
}

async function verifyAdminToken(env, token) {
  if (typeof token !== "string" || token.length < 50 || token.length > 200) return null;
  const tokenHash = await sha256Hex(token);
  return await env.DB.prepare(
    "SELECT m.id, m.name FROM admin_sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.role = 'admin' LIMIT 1"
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
          "SELECT id, name, role FROM members WHERE id = ? LIMIT 1"
        ).bind(memberId).first();
        if (!member) return json({ member: null }, 404);
        return json({ member: { ...member, isAdmin: member.role === "admin" } });
      } catch (error) {
        return json({ error: "Не удалось проверить сохранённый профиль." }, 500);
      }
    }

    if (url.pathname === "/api/members") {
      if (request.method === "GET") {
        try {
          return json(await getMembers(env));
        } catch (error) {
          return json({ error: "Не удалось загрузить список участников." }, 500);
        }
      }

      if (request.method === "POST") {
        let payload;
        try {
          payload = await request.json();
        } catch {
          return json({ error: "Отправь данные профиля в корректном формате." }, 400);
        }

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

        const nameKey = name.toLowerCase().replace(/\s+/gu, " ");
        const adminIds = {
          "готтэй ненормисов": "admin-gotteya",
          "оникс котова": "admin-onyx"
        };
        const adminId = adminIds[nameKey] || null;
        let role = "member";
        let id = crypto.randomUUID();

        if (adminId) {
          const suppliedCode = typeof payload?.adminCode === "string" ? payload.adminCode : "";
          const setting = await env.DB.prepare(
            "SELECT value FROM site_settings WHERE key = 'admin_code_hash' LIMIT 1"
          ).first();
          const suppliedHash = suppliedCode ? await sha256Hex(suppliedCode) : "";
          if (!setting?.value || suppliedHash !== setting.value) {
            return json({
              error: "Это имя закреплено за администрацией. Введи действующий код администратора."
            }, 403);
          }
          role = "admin";
          id = adminId;
        }

        try {
          await env.DB.prepare(
            "INSERT INTO members (id, name, name_key, avatar, role) VALUES (?, ?, ?, ?, ?)"
          ).bind(id, name, nameKey, avatar, role).run();
        } catch (error) {
          const message = String(error?.message || error);
          if (/unique|constraint/i.test(message)) {
            return json({ error: "Это имя уже занято. Выбери другой ник." }, 409);
          }
          return json({ error: "Не удалось сохранить регистрацию. Попробуй ещё раз." }, 500);
        }

        let adminToken = null;
        if (role === "admin") {
          adminToken = crypto.randomUUID() + crypto.randomUUID();
          const tokenHash = await sha256Hex(adminToken);
          const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
          await env.DB.prepare(
            "INSERT INTO admin_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)"
          ).bind(tokenHash, id, expiresAt).run();
        }

        const result = await getMembers(env);
        return json({
          success: true,
          member: { id, name, avatar, role },
          adminToken,
          members: result.members,
          count: result.count
        }, 201);
      }

      return json({ error: "Метод не поддерживается." }, 405);
    }

    if (url.pathname === "/api/admin/login") {
      if (request.method !== "POST") return json({ error: "Метод не поддерживается." }, 405);
      let payload;
      try { payload = await request.json(); }
      catch { return json({ error: "Неверные данные входа." }, 400); }

      const nameKey = typeof payload?.name === "string"
        ? payload.name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()
        : "";
      const adminIds = {
        "готтэй ненормисов": "admin-gotteya",
        "оникс котова": "admin-onyx"
      };
      const memberId = adminIds[nameKey];
      const code = typeof payload?.adminCode === "string" ? payload.adminCode : "";
      if (!memberId || !code) return json({ error: "Укажи имя администратора и секретный код." }, 400);

      const setting = await env.DB.prepare(
        "SELECT value FROM site_settings WHERE key = 'admin_code_hash' LIMIT 1"
      ).first();
      if (!setting?.value || await sha256Hex(code) !== setting.value) {
        return json({ error: "Неверный код администратора." }, 403);
      }

      const member = await env.DB.prepare(
        "SELECT id, name, avatar FROM members WHERE id = ? AND role = 'admin' LIMIT 1"
      ).bind(memberId).first();
      if (!member) return json({ error: "Профиль администратора ещё не зарегистрирован. Сначала пройди регистрацию." }, 404);

      const adminToken = crypto.randomUUID() + crypto.randomUUID();
      const tokenHash = await sha256Hex(adminToken);
      const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      await env.DB.prepare(
        "INSERT INTO admin_sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)"
      ).bind(tokenHash, member.id, expiresAt).run();
      return json({ success: true, member: { ...member, role: "admin" }, adminToken });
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
      } catch (error) {
        return json({ error: "Не удалось проверить права администратора." }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};

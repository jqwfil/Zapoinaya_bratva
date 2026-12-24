const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  }
});

async function getMembers(env) {
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      "SELECT name, created_at, avatar, CASE WHEN id IN ('admin-gotteya','admin-onyx') THEN 1 ELSE 0 END AS isAdmin FROM members ORDER BY CASE WHEN id IN ('admin-gotteya','admin-onyx') THEN 0 ELSE 1 END, created_at DESC LIMIT 200"
    ).all(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM members").first()
  ]);
  return {
    members: (rows.results || []).map(member => ({ ...member, isAdmin: member.isAdmin === 1 })),
    count: Number(total?.count || 0)
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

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
          return json({ error: "Отправь имя в корректном формате." }, 400);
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
        const reserved = new Set(["готтэй ненормисов", "оникс котова"]);
        if (reserved.has(nameKey)) {
          return json({ error: "Это имя закреплено за администрацией сообщества." }, 403);
        }

        try {
          await env.DB.prepare(
            "INSERT INTO members (id, name, name_key, avatar) VALUES (?, ?, ?, ?)"
          ).bind(crypto.randomUUID(), name, nameKey, avatar).run();
        } catch (error) {
          const message = String(error?.message || error);
          if (/unique|constraint/i.test(message)) {
            return json({ error: "Это имя уже занято. Выбери другой ник." }, 409);
          }
          return json({ error: "Не удалось сохранить регистрацию. Попробуй ещё раз." }, 500);
        }

        const result = await getMembers(env);
        return json({
          success: true,
          member: { id: (await env.DB.prepare("SELECT id FROM members WHERE name_key = ?").bind(nameKey).first())?.id, name, avatar },
          members: result.members,
          count: result.count
        }, 201);
      }

      return json({ error: "Метод не поддерживается." }, 405);
    }

    return env.ASSETS.fetch(request);
  }
};

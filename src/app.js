import { createApi } from './api.js';
import { createAuth } from './auth.js';
import { CURRENCIES } from './domain.js';
import { HttpError, fail } from './validate.js';

const MAX_BODY = 64 * 1024;

async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers.get('content-type') ?? '')) fail('Ожидается JSON', 415);
  if (Number(req.headers.get('content-length')) > MAX_BODY) fail('Слишком большой запрос', 413);
  const text = await req.text();
  if (text.length > MAX_BODY) fail('Слишком большой запрос', 413);
  let body;
  try { body = JSON.parse(text); } catch { fail('Неверный JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Неверный JSON');
  return body;
}

function sameOrigin(req, url) {
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    const { host } = new URL(origin);
    return host === url.host || host === req.headers.get('host');
  } catch { return false; }
}

function match(pattern, path) {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) params[a[i].slice(1)] = b[i];
    else if (a[i] !== b[i]) return null;
  }
  return params;
}

// Возвращает функцию (Request, ip) -> Response. Её используют и Node-сервер, и Netlify.
export function createApp(db, { secureCookie = false, allowRegistration = true } = {}) {
  const auth = createAuth(db, { secureCookie, allowRegistration });
  const routes = createApi(db);
  const send = (status, data, headers = {}) => new Response(typeof data === 'string' ? data : JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });

  async function route(req, ip) {
    const url = new URL(req.url);
    const path = url.pathname;
    const { method } = req;
    const cookies = req.headers.get('cookie');
    if (method !== 'GET' && !sameOrigin(req, url)) fail('Запрос с другого сайта отклонён', 403);
    const hasBody = method === 'POST' || method === 'PUT' || (method === 'DELETE' && path === '/api/account');
    const body = hasBody ? await readBody(req) : {};
    const meta = { currencies: CURRENCIES };

    if (method === 'POST' && (path === '/api/register' || path === '/api/login')) {
      const r = await (path === '/api/login' ? auth.login(body, ip) : auth.register(body, ip));
      return send(200, { user: r.user, ...meta }, { 'Set-Cookie': r.cookie });
    }

    const user = await auth.user(cookies);
    if (!user) fail('Войдите в аккаунт', 401);
    if (path === '/api/me' && method === 'GET') return send(200, { user, ...meta });
    if (path === '/api/logout' && method === 'POST') {
      await auth.logout(cookies);
      return send(200, { ok: true }, { 'Set-Cookie': auth.clearCookie });
    }
    if (path === '/api/account' && method === 'DELETE') {
      await auth.deleteAccount(user, body);
      return send(200, { ok: true }, { 'Set-Cookie': auth.clearCookie });
    }

    for (const [verb, pattern, handler] of routes) {
      const params = verb === method && match(pattern, path);
      if (!params) continue;
      const result = await handler({ user, params, query: url.searchParams, body });
      if (!result?.file) return send(200, result);
      return send(200, result.content, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${result.file}"`,
      });
    }
    return fail('Не найдено', 404);
  }

  return async (req, ip) => {
    try { return await route(req, ip); } catch (err) {
      if (err instanceof HttpError) return send(err.status, { error: err.message });
      console.error(err);
      return send(500, { error: 'Ошибка сервера. Попробуйте ещё раз' });
    }
  };
}

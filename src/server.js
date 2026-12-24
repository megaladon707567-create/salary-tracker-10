import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApi } from './api.js';
import { createAuth } from './auth.js';
import { openDb } from './db.js';
import { CURRENCIES } from './domain.js';
import { HttpError, fail } from './validate.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/icon.svg': 'icon.svg' };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const MAX_BODY = 64 * 1024;

const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

async function readBody(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) fail('Ожидается JSON', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) fail('Слишком большой запрос', 413);
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('Неверный JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Неверный JSON');
  return body;
}

function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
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

export function createApp({ dbPath, secureCookie = false, allowRegistration = true }) {
  const db = openDb(dbPath);
  const auth = createAuth(db, { secureCookie, allowRegistration });
  const routes = createApi(db);

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(typeof data === 'string' ? data : JSON.stringify(data));
    };

    if (!path.startsWith('/api/')) {
      if (req.method !== 'GET' || !Object.hasOwn(FILES, path)) fail('Страница не найдена', 404);
      const file = FILES[path];
      const content = await readFile(join(ROOT, 'public', file));
      res.writeHead(200, { ...SECURITY, 'Content-Type': `${TYPES[extname(file)]}; charset=utf-8`, 'Cache-Control': 'no-cache' });
      return res.end(content);
    }

    const writes = req.method !== 'GET';
    if (writes && !sameOrigin(req)) fail('Запрос с другого сайта отклонён', 403);
    const hasBody = req.method === 'POST' || req.method === 'PUT' || path === '/api/account';
    const body = writes && hasBody ? await readBody(req) : {};
    const ip = req.socket.remoteAddress;
    const meta = { currencies: CURRENCIES };

    if (req.method === 'POST' && (path === '/api/register' || path === '/api/login')) {
      const r = await (path === '/api/login' ? auth.login(body, ip) : auth.register(body, ip));
      return send(200, { user: r.user, ...meta }, { 'Set-Cookie': r.cookie });
    }

    const user = auth.user(req);
    if (!user) fail('Войдите в аккаунт', 401);

    if (path === '/api/me' && req.method === 'GET') return send(200, { user, ...meta });
    if (path === '/api/logout' && req.method === 'POST') {
      auth.logout(req);
      return send(200, { ok: true }, { 'Set-Cookie': auth.clearCookie });
    }
    if (path === '/api/account' && req.method === 'DELETE') {
      await auth.deleteAccount(user, body);
      return send(200, { ok: true }, { 'Set-Cookie': auth.clearCookie });
    }

    for (const [method, pattern, handler] of routes) {
      if (method !== req.method) continue;
      const params = match(pattern, path);
      if (!params) continue;
      const result = handler({ user, params, query: url.searchParams, body });
      if (result?.file) {
        return send(200, result.content, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${result.file}"`,
        });
      }
      return send(200, result);
    }
    fail('Не найдено', 404);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      const known = err instanceof HttpError;
      if (!known) console.error(err);
      if (res.headersSent) return res.destroy();
      res.writeHead(known ? err.status : 500, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end(JSON.stringify({ error: known ? err.message : 'Ошибка сервера' }));
    });
  });
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  const host = process.env.HOST ?? '127.0.0.1';
  const server = createApp({
    dbPath: process.env.DB_PATH ?? join(ROOT, 'data', 'salary.db'),
    secureCookie: process.env.COOKIE_SECURE === '1',
    allowRegistration: process.env.ALLOW_REGISTRATION !== '0',
  });
  server.listen(port, host, () => console.log(`Salary Tracker: http://${host}:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
  }
}

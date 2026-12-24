// Локальный запуск. На Netlify вместо него работает netlify/functions/api.mjs.
import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from './app.js';
import { createDb } from './db/index.js';
import { sqliteDriver } from './db/sqlite.js';
import { tursoDriver } from './db/turso.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};
const FILES = ['index.html', 'app.js', 'style.css', 'icon.svg', 'icon-180.png', 'icon-512.png', 'manifest.webmanifest'];
const MAX_BODY = 64 * 1024;

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Лишнее не храним, но размер передаём дальше: приложение ответит 413.
    if (size <= MAX_BODY + 1) chunks.push(chunk);
  }
  return size > MAX_BODY ? 'x'.repeat(MAX_BODY + 1) : Buffer.concat(chunks);
}

export function createServer(app) {
  return createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        const data = req.method === 'GET' || req.method === 'HEAD' ? undefined : await body(req);
        const headers = new Headers();
        for (const name of ['host', 'origin', 'cookie', 'content-type']) if (req.headers[name]) headers.set(name, req.headers[name]);
        const out = await app(new Request(url, { method: req.method, headers, body: data?.length ? data : undefined }), req.socket.remoteAddress);
        res.writeHead(out.status, Object.fromEntries(out.headers));
        return res.end(Buffer.from(await out.arrayBuffer()));
      }
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!FILES.includes(file)) { res.writeHead(404); return res.end(); }
      const content = await readFile(join(ROOT, 'public', file));
      res.writeHead(200, {
        'Content-Type': TYPES[extname(file)], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      });
      return res.end(content);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(400);
      return res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { env } = process;
  const port = Number(env.PORT ?? 3000);
  const host = env.HOST ?? '127.0.0.1';
  const db = await createDb(env.TURSO_DATABASE_URL
    ? tursoDriver(env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN ?? '')
    : sqliteDriver(env.DB_PATH ?? join(ROOT, 'data', 'salary.db')));
  const server = createServer(createApp(db, { secureCookie: env.COOKIE_SECURE === '1', allowRegistration: env.ALLOW_REGISTRATION !== '0' }));
  server.listen(port, host, () => console.log(`Salary Tracker: http://${host}:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { server.close(() => { db.close(); process.exit(0); }); server.closeAllConnections(); });
  }
}

import { createApp } from '../../src/app.js';
import { createDb } from '../../src/db/index.js';
import { tursoDriver } from '../../src/db/turso.js';

let app;

async function start() {
  const { TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: token, ALLOW_REGISTRATION } = process.env;
  const db = await createDb(tursoDriver(url, token));
  return createApp(db, { secureCookie: true, allowRegistration: ALLOW_REGISTRATION !== '0' });
}

export default async (req, context) => {
  if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
    return Response.json({ error: 'База не настроена: добавьте TURSO_DATABASE_URL и TURSO_AUTH_TOKEN в Netlify' }, { status: 503 });
  }
  try {
    app ??= start();
    return (await app)(req, context.ip);
  } catch (err) {
    app = undefined; // следующий запрос попробует подключиться заново
    console.error(err);
    return Response.json({ error: 'Нет связи с базой. Проверьте адрес и токен Turso в Netlify' }, { status: 503 });
  }
};

export const config = { path: '/api/*' };

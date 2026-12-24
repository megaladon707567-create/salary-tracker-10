import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { JOB_TABLES } from './db/schema.js';
import { credentials, fail } from './validate.js';

const scryptAsync = promisify(scrypt);
const SESSION_MS = 30 * 86400000;
const WINDOW_MS = 15 * 60000;
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await scryptAsync(password, salt, 64);
  return `${salt}:${key.toString('hex')}`;
}

async function checkPassword(password, stored) {
  const actual = await hashPassword(password, stored.split(':')[0]);
  return timingSafeEqual(Buffer.from(actual), Buffer.from(stored));
}

export function createAuth(db, { secureCookie, allowRegistration }) {
  // Счётчик попыток лежит в базе: на Netlify у функций нет общей памяти.
  async function hit(key, limit) {
    const now = Date.now();
    const row = await db.get(`INSERT INTO attempt VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET
      n = CASE WHEN until < ? THEN 1 ELSE n + 1 END,
      until = CASE WHEN until < ? THEN excluded.until ELSE until END
      RETURNING n`, sha(key), now + WINDOW_MS, now, now);
    if (row.n > limit) fail('Слишком много попыток. Повторите через 15 минут', 429);
  }
  let dummy;

  const cookie = (value, maxAge) =>
    `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;

  async function startSession(userId, first = []) {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    await db.batch([
      ...first,
      ['DELETE FROM session WHERE expires_at < ?', now],
      ['DELETE FROM attempt WHERE until < ?', now],
      ['INSERT INTO session VALUES (?, ?, ?)', sha(token), userId, now + SESSION_MS],
    ]);
    return cookie(token, SESSION_MS / 1000);
  }

  const tokenOf = (header) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(header ?? '')?.[1];
  const passwordOf = (body) => (typeof body.password === 'string' ? body.password.slice(0, 200) : '');

  return {
    clearCookie: cookie('', 0),

    async user(cookieHeader) {
      const token = tokenOf(cookieHeader);
      if (!token) return null;
      return await db.get(`SELECT u.id, u.email FROM session s JOIN user u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`, sha(token), Date.now()) ?? null;
    },

    async register(body, ip) {
      if (!allowRegistration) fail('Регистрация отключена', 403);
      await hit(`reg:${ip}`, 20);
      const { email, password } = credentials(body);
      if (await db.get('SELECT 1 AS x FROM user WHERE email = ?', email)) fail('Этот email уже зарегистрирован', 409);
      const id = randomUUID();
      const hash = await hashPassword(password);
      const session = await startSession(id, [['INSERT INTO user VALUES (?, ?, ?, ?)', id, email, hash, new Date().toISOString()]]);
      return { cookie: session, user: { id, email } };
    },

    async login(body, ip) {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 200) : '';
      const key = `login:${ip}:${email}`;
      await hit(key, 10);
      const row = await db.get('SELECT * FROM user WHERE email = ?', email);
      // Для несуществующего email проверка занимает столько же времени.
      const stored = row?.password_hash ?? (dummy ??= await hashPassword(randomBytes(16).toString('hex')));
      const ok = await checkPassword(passwordOf(body), stored);
      if (!row || !ok) fail('Неверный email или пароль', 401);
      const session = await startSession(row.id, [['DELETE FROM attempt WHERE key = ?', sha(key)]]);
      return { cookie: session, user: { id: row.id, email: row.email } };
    },

    async logout(cookieHeader) {
      const token = tokenOf(cookieHeader);
      if (token) await db.run('DELETE FROM session WHERE token_hash = ?', sha(token));
    },

    async deleteAccount(user, body) {
      await hit(`delete:${user.id}`, 10);
      const row = await db.get('SELECT password_hash FROM user WHERE id = ?', user.id);
      if (!row || !(await checkPassword(passwordOf(body), row.password_hash))) fail('Неверный пароль', 403);
      await db.batch([
        ...JOB_TABLES.map((t) => [`DELETE FROM ${t} WHERE job_id IN (SELECT id FROM job WHERE user_id = ?)`, user.id]),
        ['DELETE FROM job WHERE user_id = ?', user.id],
        ['DELETE FROM session WHERE user_id = ?', user.id],
        ['DELETE FROM user WHERE id = ?', user.id],
      ]);
    },
  };
}

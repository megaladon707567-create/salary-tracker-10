import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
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
  // Счётчик живёт в памяти одного процесса.
  const attempts = new Map();
  const hit = (key, limit) => {
    const now = Date.now();
    if (attempts.size > 5000) for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
    let rec = attempts.get(key);
    if (!rec || rec.until < now) attempts.set(key, (rec = { n: 0, until: now + WINDOW_MS }));
    if (++rec.n > limit) fail('Слишком много попыток. Повторите через 15 минут', 429);
  };
  const dummy = hashPassword(randomBytes(16).toString('hex'));

  const cookie = (value, maxAge) =>
    `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;

  function startSession(userId) {
    const token = randomBytes(32).toString('hex');
    db.prepare('DELETE FROM session WHERE expires_at < ?').run(Date.now());
    db.prepare('INSERT INTO session VALUES (?, ?, ?)').run(sha(token), userId, Date.now() + SESSION_MS);
    return cookie(token, SESSION_MS / 1000);
  }

  const tokenOf = (req) => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie ?? '')?.[1];

  return {
    clearCookie: cookie('', 0),

    user(req) {
      const token = tokenOf(req);
      if (!token) return null;
      return db.prepare(`SELECT u.id, u.email FROM session s JOIN user u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha(token), Date.now()) ?? null;
    },

    async register(body, ip) {
      if (!allowRegistration) fail('Регистрация отключена', 403);
      hit(`reg:${ip}`, 20);
      const { email, password } = credentials(body);
      const hash = await hashPassword(password);
      if (db.prepare('SELECT 1 FROM user WHERE email = ?').get(email)) fail('Этот email уже зарегистрирован', 409);
      const id = randomUUID();
      db.prepare('INSERT INTO user VALUES (?, ?, ?, ?)').run(id, email, hash, new Date().toISOString());
      return { cookie: startSession(id), user: { id, email } };
    },

    async login(body, ip) {
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 200) : '';
      const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
      const key = `login:${ip}:${email}`;
      hit(key, 10);
      const row = db.prepare('SELECT * FROM user WHERE email = ?').get(email);
      const ok = await checkPassword(password, row?.password_hash ?? (await dummy));
      if (!row || !ok) fail('Неверный email или пароль', 401);
      attempts.delete(key);
      return { cookie: startSession(row.id), user: { id: row.id, email: row.email } };
    },

    logout(req) {
      const token = tokenOf(req);
      if (token) db.prepare('DELETE FROM session WHERE token_hash = ?').run(sha(token));
    },

    async deleteAccount(user, body) {
      hit(`delete:${user.id}`, 10);
      const row = db.prepare('SELECT password_hash FROM user WHERE id = ?').get(user.id);
      const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
      if (!row || !(await checkPassword(password, row.password_hash))) fail('Неверный пароль', 403);
      db.prepare('DELETE FROM user WHERE id = ?').run(user.id);
    },
  };
}

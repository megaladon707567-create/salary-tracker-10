import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db/index.js';
import { sqliteDriver } from '../src/db/sqlite.js';
import { tursoDriver } from '../src/db/turso.js';
import { createServer } from '../src/server.js';
import { fakeTurso } from './fake-turso.js';

const listen = async (server) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${server.address().port}`;
};

for (const kind of ['sqlite', 'turso']) describe(kind, () => {
const servers = [];
let base;
let db;
before(async () => {
  let driver = sqliteDriver(':memory:');
  if (kind === 'turso') {
    servers.push(fakeTurso('secret'));
    driver = tursoDriver(await listen(servers[0]), 'secret');
  }
  db = await createDb(driver);
  servers.push(createServer(createApp(db)));
  base = await listen(servers.at(-1));
});
after(() => servers.forEach((s) => { s.close(); s.closeAllConnections(); }));

test('транзакция откатывается целиком', async () => {
  const add = (id) => ["INSERT INTO attempt VALUES (?, 1, 0)", id];
  await assert.rejects(db.batch([add('a'), add('b'), add('a')]));
  assert.equal(await db.get('SELECT * FROM attempt WHERE key = ?', 'b'), undefined);
});

test('слишком большой запрос отклоняется', async () => {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'x'.repeat(70000) }) });
  assert.equal(res.status, 413);
});

let n = 0;
async function client() {
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, body: res.headers.get('content-type').includes('json') ? JSON.parse(text) : text };
  };
  call.email = `user${++n}@example.com`;
  assert.equal((await call('POST', '/api/register', { email: call.email, password: 'test-pass-1' })).status, 200);
  return call;
}
const hourly = { name: 'Кафе', pay_type: 'hourly', currency: 'UZS', start_date: '2026-01-01', payday_day: 5, payday_offset: 1, rate: 2500000 };
const newJob = async (c, over = {}) => (await c('POST', '/api/jobs', { ...hourly, ...over })).body.id;

test('полный путь: работа, смена, выплата, сверка, экспорт', async () => {
  const c = await client();
  const id = await newJob(c);
  assert.equal((await c('POST', `/api/jobs/${id}/entries`, { work_date: '2026-06-10', start_min: 1320, end_min: 360, break_min: 30, note: '=1+1' })).status, 200);
  assert.equal((await c('POST', `/api/jobs/${id}/payments`, { period: '2026-06', paid_date: '2026-07-05', amount: 18750000, kind: 'salary', method: 'card' })).status, 200);
  const s = (await c('GET', `/api/jobs/${id}/summary?period=2026-06&today=2026-07-10`)).body.summary;
  assert.equal(s.net, 18750000);
  assert.equal(s.status, 'match');
  const summary = (await c('GET', '/api/export/summary.csv')).body;
  assert.match(summary, /Кафе;2026-06;UZS;187500\.00;0\.00;187500\.00;187500\.00;0\.00;match/);
  assert.match((await c('GET', '/api/export/entries.csv')).body, /'=1\+1/);
});

test('чужие данные недоступны', async () => {
  const a = await client();
  const b = await client();
  const id = await newJob(a);
  const entry = (await a('POST', `/api/jobs/${id}/entries`, { work_date: '2026-06-10', start_min: 540, end_min: 1020 })).body.ids[0];
  assert.equal((await b('GET', `/api/jobs/${id}/summary?period=2026-06`)).status, 404);
  assert.equal((await b('PUT', `/api/jobs/${id}`, hourly)).status, 404);
  assert.equal((await b('POST', `/api/jobs/${id}/payments`, {})).status, 404);
  assert.equal((await b('DELETE', `/api/entries/${entry}`)).status, 404);
  assert.equal((await a('DELETE', `/api/jobs/${id}`)).status, 200);
  assert.deepEqual((await a('GET', '/api/jobs')).body, []);
  assert.deepEqual((await b('GET', '/api/jobs')).body, []);
});

test('вход обязателен, чужой Origin отклоняется', async () => {
  assert.equal((await fetch(`${base}/api/jobs`)).status, 401);
  const c = await client();
  assert.equal((await c('POST', '/api/jobs', hourly, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await c('POST', '/api/logout', {})).status, 200);
  assert.equal((await c('GET', '/api/jobs')).status, 401);
});

test('проверки ввода', async () => {
  const c = await client();
  const id = await newJob(c);
  const add = async (e) => (await c('POST', `/api/jobs/${id}/entries`, { work_date: '2026-06-10', ...e })).status;
  assert.equal(await add({ start_min: 540, end_min: 1020, break_min: 480 }), 400);
  assert.equal(await add({ start_min: 540, end_min: 540 }), 400);
  assert.equal(await add({ start_min: 540 }), 400);
  assert.equal(await add({}), 400);
  assert.equal(await add({ start_min: 540, end_min: 1020, work_date: '2025-12-31' }), 400);
  assert.equal(await add({ start_min: 540, end_min: 1020, work_date: '2026-02-30' }), 400);
  assert.equal((await c('POST', `/api/jobs/${id}/adjustments`, { kind: 'deduction', category: 'tax', mode: 'percent', value: 10001, period_from: '2026-06' })).status, 400);
  assert.equal((await c('POST', '/api/jobs', { ...hourly, name: ' ' })).status, 400);
});

test('оклад: повтор дня отменяет всю группу', async () => {
  const c = await client();
  const id = await newJob(c, { pay_type: 'salary' });
  assert.equal((await c('POST', `/api/jobs/${id}/entries`, { dates: ['2026-06-02'] })).status, 200);
  assert.equal((await c('POST', `/api/jobs/${id}/entries`, { dates: ['2026-06-01', '2026-06-02'] })).status, 409);
  assert.equal((await c('GET', `/api/jobs/${id}/summary?period=2026-06`)).body.entries.length, 1);
});

test('пересечение смен через полночь даёт предупреждение', async () => {
  const c = await client();
  const id = await newJob(c);
  await c('POST', `/api/jobs/${id}/entries`, { work_date: '2026-06-10', start_min: 1320, end_min: 360 });
  const r = await c('POST', `/api/jobs/${id}/entries`, { work_date: '2026-06-11', start_min: 300, end_min: 600 });
  assert.equal(r.status, 200);
  assert.equal(r.body.warnings.length, 1);
});

test('T6: валюты не складываются', async () => {
  const c = await client();
  for (const currency of ['UZS', 'USD']) {
    const id = await newJob(c, { currency, pay_type: 'shift', rate: 1000 });
    await c('POST', `/api/jobs/${id}/entries`, { work_date: '2026-06-10' });
  }
  const { totals } = (await c('GET', '/api/overview?period=2026-06')).body;
  assert.equal(totals.UZS.net, 1000);
  assert.equal(totals.USD.net, 1000);
});

test('T8: новый налог не меняет прошлые месяцы', async () => {
  const c = await client();
  const id = await newJob(c, { pay_type: 'shift', rate: 10000 });
  await c('POST', `/api/jobs/${id}/entries`, { dates: ['2026-05-10', '2026-06-10'] });
  const tax = { kind: 'deduction', category: 'tax', mode: 'percent' };
  await c('POST', `/api/jobs/${id}/adjustments`, { ...tax, value: 1000, period_from: '2026-01', period_to: '2026-05' });
  await c('POST', `/api/jobs/${id}/adjustments`, { ...tax, value: 2000, period_from: '2026-06' });
  const net = async (p) => (await c('GET', `/api/jobs/${id}/summary?period=${p}`)).body.summary.net;
  assert.equal(await net('2026-05'), 9000);
  assert.equal(await net('2026-06'), 8000);
});

test('работа: смена даты начала и запрет менять валюту', async () => {
  const c = await client();
  const id = await newJob(c);
  assert.equal((await c('PUT', `/api/jobs/${id}`, { ...hourly, start_date: '2025-12-01' })).status, 200);
  assert.equal((await c('POST', `/api/jobs/${id}/entries`, { work_date: '2025-12-10', start_min: 540, end_min: 1020 })).status, 200);
  assert.equal((await c('GET', `/api/jobs/${id}/summary?period=2025-12`)).body.summary.base, 20000000);
  assert.equal((await c('PUT', `/api/jobs/${id}`, { ...hourly, start_date: '2025-12-01', currency: 'USD' })).status, 409);
  assert.equal((await c('PUT', `/api/jobs/${id}`, hourly)).status, 409);
});

test('подбор пароля ограничен, удаление аккаунта требует пароль', async () => {
  const c = await client();
  await newJob(c);
  assert.equal((await c('DELETE', '/api/account', { password: 'wrong' })).status, 403);
  assert.equal((await c('DELETE', '/api/account', { password: 'test-pass-1' })).status, 200);
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await c('POST', '/api/login', { email: c.email, password: 'wrong-pass' })).status);
  assert.equal(codes[9], 401);
  assert.equal(codes[10], 429);
});
});

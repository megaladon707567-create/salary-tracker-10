import { randomUUID } from 'node:crypto';
import { JOB_TABLES } from './db/schema.js';
import { CURRENCIES, calculate, calendarWorkingDays, isDate, nextPay, shiftLength, shiftPeriod } from './domain.js';
import * as v from './validate.js';

const { fail } = v;
const TABLES = { entries: 'work_entry', adjustments: 'adjustment', payments: 'payment' };

export function createApi(db) {
  // Имена таблиц и колонок приходят только из этого кода, значения всегда передаются параметрами.
  const insertSql = (table, row) => {
    const keys = Object.keys(row);
    return [`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...Object.values(row)];
  };
  const updateSql = (table, id, row) =>
    [`UPDATE ${table} SET ${Object.keys(row).map((k) => `${k} = ?`).join(',')} WHERE id = ?`, ...Object.values(row), id];
  const insert = (table, row) => db.run(...insertSql(table, row));
  const update = (table, id, row) => db.run(...updateSql(table, id, row));

  const jobOf = async (user, id) =>
    await db.get('SELECT * FROM job WHERE id = ? AND user_id = ?', id, user.id) ?? fail('Работа не найдена', 404);
  const ratesOf = (jobId) => db.all('SELECT * FROM rate WHERE job_id = ? ORDER BY effective_from', jobId);
  const owned = async (user, table, id) =>
    await db.get(`SELECT t.* FROM ${table} t JOIN job j ON j.id = t.job_id WHERE t.id = ? AND j.user_id = ?`, id, user.id)
    ?? fail('Запись не найдена', 404);
  const todayFrom = (q) => (isDate(q.get('today')) ? q.get('today') : new Date().toISOString().slice(0, 10));

  // Все данные пользователя за период читаются за одно обращение к базе.
  async function loadAll(user, from = '0000-00', to = '9999-99') {
    const t = (table, where, order) => [`SELECT t.* FROM ${table} t JOIN job j ON j.id = t.job_id
      WHERE j.user_id = ? ${where} ORDER BY ${order}`, user.id];
    const [jobs, ...tables] = await db.query([
      ['SELECT * FROM job WHERE user_id = ? ORDER BY is_active DESC, rowid', user.id],
      t('rate', '', 't.effective_from'),
      [...t('work_entry', 'AND t.work_date BETWEEN ? AND ?', 't.work_date, t.start_min'), `${from}-00`, `${to}-99`],
      [...t('adjustment', 'AND t.period_from <= ? AND (t.period_to IS NULL OR t.period_to >= ?)', 't.rowid'), to, from],
      [...t('payment', 'AND t.period BETWEEN ? AND ?', 't.paid_date'), from, to],
      [...t('period_override', 'AND t.period BETWEEN ? AND ?', 't.period'), from, to],
    ]);
    const [rates, entries, adjustments, payments, overrides] = tables.map((list) => Object.groupBy(list, (x) => x.job_id));
    return { jobs, rates, entries, adjustments, payments, overrides };
  }

  function view(data, job, period, today) {
    const rates = data.rates[job.id] ?? [];
    const entries = (data.entries[job.id] ?? []).filter((e) => e.work_date.startsWith(period));
    const adjustments = (data.adjustments[job.id] ?? [])
      .filter((a) => a.period_from <= period && (a.period_to == null || a.period_to >= period));
    const payments = (data.payments[job.id] ?? []).filter((p) => p.period === period);
    const override = data.overrides[job.id]?.find((o) => o.period === period);
    const workingDays = override?.working_days ?? calendarWorkingDays(period, job.weekdays_mask);
    const summary = calculate({ job, period, rates, entries, adjustments, payments, workingDays, today });
    return { job, period, rates, entries, adjustments, payments, overridden: Boolean(override), summary };
  }

  function totals(list) {
    const out = {};
    for (const { job, summary } of list) {
      const t = (out[job.currency] ??= { accrued: 0, withheld: 0, net: 0, paid: 0, remaining: 0 });
      for (const k of Object.keys(t)) t[k] += summary[k];
    }
    return out;
  }

  const activePeriods = (data, job) => [...new Set([
    ...(data.entries[job.id] ?? []).map((e) => e.work_date.slice(0, 7)),
    ...(data.payments[job.id] ?? []).map((p) => p.period),
    ...(data.adjustments[job.id] ?? []).filter((a) => a.period_from === a.period_to).map((a) => a.period_from),
  ])].sort();

  async function entryWarnings(user, job, rows) {
    const dates = rows.map((r) => r.work_date).sort();
    const data = await loadAll(user, shiftPeriod(dates[0].slice(0, 7), -1), shiftPeriod(dates.at(-1).slice(0, 7), 1));
    const out = new Set();
    const span = (e) => {
      const from = Date.parse(e.work_date) / 60000 + e.start_min;
      return [from, from + shiftLength(e.start_min, e.end_min)];
    };
    const timed = data.jobs.flatMap((j) => (data.entries[j.id] ?? [])
      .filter((e) => e.start_min != null).map((e) => ({ id: e.id, name: j.name, span: span(e) })));
    for (const row of rows) {
      if (row.start_min == null) continue;
      if (shiftLength(row.start_min, row.end_min) > 960) out.add('Смена длиннее 16 часов');
      const [a, b] = span(row);
      for (const other of timed) {
        if (other.id !== row.id && a < other.span[1] && other.span[0] < b) {
          out.add(`Смена ${row.work_date} пересекается с другой: ${other.name}`);
        }
      }
    }
    if (job.pay_type === 'salary') {
      for (const p of new Set(dates.map((d) => d.slice(0, 7)))) {
        const { summary } = view(data, job, p, dates[0]);
        if (summary.count > summary.workingDays) out.add(`За ${p} отмечено дней больше, чем рабочих`);
      }
    }
    return [...out];
  }

  async function noDuplicateDays(job, rows) {
    if (job.pay_type !== 'salary') return;
    if (new Set(rows.map((r) => r.work_date)).size < rows.length) fail('Один день указан дважды');
    const found = await db.query(rows.map((r) =>
      ['SELECT work_date FROM work_entry WHERE job_id = ? AND work_date = ? AND id <> ?', job.id, r.work_date, r.id]));
    const taken = found.flat()[0];
    if (taken) fail(`День ${taken.work_date} уже отмечен`, 409);
  }

  const money = (minor, currency) => {
    const digits = CURRENCIES[currency];
    const s = String(Math.abs(minor)).padStart(digits + 1, '0');
    const body = digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s;
    return minor < 0 ? `-${body}` : body;
  };
  const safeText = (s) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
  const time = (m) => (m == null ? '' : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  const csv = (rows) =>
    `\ufeff${rows.map((r) => r.map((c) => (/[;"\r\n]/.test(String(c)) ? `"${String(c).replaceAll('"', '""')}"` : c)).join(';')).join('\r\n')}\r\n`;

  const exporters = {
    entries: (data, job) => (data.entries[job.id] ?? [])
      .map((e) => [safeText(job.name), e.work_date, time(e.start_min), time(e.end_min), e.break_min, safeText(e.note)]),
    adjustments: (data, job) => (data.adjustments[job.id] ?? [])
      .map((a) => [safeText(job.name), a.kind, a.category, a.mode,
        a.mode === 'fixed' ? money(a.value, job.currency) : (a.value / 100).toFixed(2),
        a.mode === 'fixed' ? job.currency : '%', a.period_from, a.period_to ?? '', safeText(a.comment)]),
    payments: (data, job) => (data.payments[job.id] ?? [])
      .map((p) => [safeText(job.name), p.period, p.paid_date, money(p.amount, job.currency), job.currency, p.kind, p.method]),
    summary: (data, job, today) => activePeriods(data, job).map((p) => {
      const { summary: s } = view(data, job, p, today);
      return [safeText(job.name), p, job.currency,
        ...[s.accrued, s.withheld, s.net, s.paid, s.remaining].map((n) => money(n, job.currency)), s.status];
    }),
  };
  const headers = {
    entries: ['Работа', 'Дата', 'Начало', 'Конец', 'Перерыв, мин', 'Заметка'],
    adjustments: ['Работа', 'Вид', 'Категория', 'Способ', 'Значение', 'Единица', 'С месяца', 'По месяц', 'Комментарий'],
    payments: ['Работа', 'Период', 'Дата', 'Сумма', 'Валюта', 'Вид', 'Способ'],
    summary: ['Работа', 'Период', 'Валюта', 'Начислено', 'Удержано', 'На руки', 'Выплачено', 'Осталось', 'Статус'],
  };

  // [метод, путь, обработчик({ user, params, query, body })]
  return [
    ['GET', '/api/jobs', async ({ user }) => {
      const [jobs, rates] = await db.query([
        ['SELECT * FROM job WHERE user_id = ? ORDER BY is_active DESC, rowid', user.id],
        ['SELECT r.* FROM rate r JOIN job j ON j.id = r.job_id WHERE j.user_id = ? ORDER BY r.effective_from', user.id],
      ]);
      return jobs.map((j) => ({ ...j, rates: rates.filter((x) => x.job_id === j.id) }));
    }],

    ['POST', '/api/jobs', async ({ user, body }) => {
      const row = { id: randomUUID(), user_id: user.id, ...v.job(body) };
      const first = v.amount(body.rate);
      await db.batch([
        insertSql('job', row),
        insertSql('rate', { id: randomUUID(), job_id: row.id, amount: first, effective_from: row.start_date }),
      ]);
      return { id: row.id };
    }],

    ['PUT', '/api/jobs/:id', async ({ user, params, body }) => {
      const old = await jobOf(user, params.id);
      const next = v.job(body);
      const month = next.start_date.slice(0, 7);
      const [entries, payments, adjustments, rates] = await db.query([
        ['SELECT min(work_date) AS first FROM work_entry WHERE job_id = ?', old.id],
        ['SELECT min(period) AS first FROM payment WHERE job_id = ?', old.id],
        ['SELECT min(period_from) AS first FROM adjustment WHERE job_id = ?', old.id],
        ['SELECT * FROM rate WHERE job_id = ? ORDER BY effective_from', old.id],
      ]);
      const [entry, payment, adjustment] = [entries, payments, adjustments].map((x) => x[0].first);
      if ((entry || payment || adjustment) && (next.pay_type !== old.pay_type || next.currency !== old.currency)) {
        fail('Тип оплаты и валюту нельзя изменить: по этой работе уже есть записи', 409);
      }
      const changes = [updateSql('job', old.id, next)];
      if (next.start_date !== old.start_date) {
        if ((entry && entry < next.start_date) || (payment && payment < month) || (adjustment && adjustment < month)) {
          fail('До новой даты начала уже есть записи', 409);
        }
        if (rates[1] && rates[1].effective_from <= next.start_date) fail('До новой даты начала уже менялась ставка', 409);
        changes.push(updateSql('rate', rates[0].id, { effective_from: next.start_date }));
      }
      await db.batch(changes);
      return { ok: true };
    }],

    ['DELETE', '/api/jobs/:id', async ({ user, params }) => {
      const job = await jobOf(user, params.id);
      await db.batch([...JOB_TABLES.map((t) => [`DELETE FROM ${t} WHERE job_id = ?`, job.id]), ['DELETE FROM job WHERE id = ?', job.id]]);
      return { ok: true };
    }],

    ['POST', '/api/jobs/:id/rates', async ({ user, params, body, query }) => {
      const job = await jobOf(user, params.id);
      const row = { id: randomUUID(), job_id: job.id, amount: v.amount(body.amount), effective_from: v.date(body.effective_from) };
      if (row.effective_from < job.start_date) fail('Ставка не может начинаться раньше учёта');
      if (await db.get('SELECT 1 AS x FROM rate WHERE job_id = ? AND effective_from = ?', job.id, row.effective_from)) {
        fail('На эту дату ставка уже есть. Удалите её или выберите другую дату', 409);
      }
      await insert('rate', row);
      return { id: row.id, warnings: row.effective_from < todayFrom(query) ? ['Ставка действует с прошедшей даты: старые расчёты изменятся'] : [] };
    }],

    ['PUT', '/api/rates/:id', async ({ user, params, body }) => {
      const rate = await owned(user, 'rate', params.id);
      await update('rate', rate.id, { amount: v.amount(body.amount) });
      return { ok: true };
    }],

    ['DELETE', '/api/rates/:id', async ({ user, params }) => {
      const rate = await owned(user, 'rate', params.id);
      if ((await ratesOf(rate.job_id))[0].id === rate.id) fail('Первую ставку нельзя удалить, но можно изменить', 409);
      await db.run('DELETE FROM rate WHERE id = ?', rate.id);
      return { ok: true };
    }],

    ['PUT', '/api/jobs/:id/periods/:period', async ({ user, params, body }) => {
      const job = await jobOf(user, params.id);
      const period = v.period(params.period);
      const days = v.workingDays(body.working_days);
      if (days == null) await db.run('DELETE FROM period_override WHERE job_id = ? AND period = ?', job.id, period);
      else await db.run('INSERT OR REPLACE INTO period_override VALUES (?, ?, ?)', job.id, period, days);
      return { ok: true };
    }],

    // Можно передать несколько дат сразу: сохраняются либо все, либо ни одной.
    ['POST', '/api/jobs/:id/entries', async ({ user, params, body }) => {
      const job = await jobOf(user, params.id);
      const dates = body.dates ?? [body.work_date];
      if (!Array.isArray(dates) || !dates.length || dates.length > 31) fail('Выберите от 1 до 31 дня');
      const rows = dates.map((d) => ({ id: randomUUID(), job_id: job.id, ...v.entry({ ...body, work_date: d }, job) }));
      await noDuplicateDays(job, rows);
      await db.batch(rows.map((r) => insertSql('work_entry', r)));
      return { ids: rows.map((r) => r.id), warnings: await entryWarnings(user, job, rows) };
    }],

    ['POST', '/api/jobs/:id/adjustments', async ({ user, params, body }) => {
      const job = await jobOf(user, params.id);
      const row = { id: randomUUID(), job_id: job.id, ...v.adjustment(body, job) };
      await insert('adjustment', row);
      return { id: row.id };
    }],

    ['POST', '/api/jobs/:id/payments', async ({ user, params, body }) => {
      const job = await jobOf(user, params.id);
      const row = { id: randomUUID(), job_id: job.id, ...v.payment(body, job) };
      await insert('payment', row);
      return { id: row.id };
    }],

    ['PUT', '/api/entries/:id', async ({ user, params, body }) => {
      const old = await owned(user, 'work_entry', params.id);
      const job = await jobOf(user, old.job_id);
      const row = { id: old.id, ...v.entry(body, job) };
      await noDuplicateDays(job, [row]);
      await update('work_entry', old.id, row);
      return { warnings: await entryWarnings(user, job, [row]) };
    }],

    ['PUT', '/api/adjustments/:id', async ({ user, params, body }) => {
      const old = await owned(user, 'adjustment', params.id);
      await update('adjustment', old.id, v.adjustment(body, await jobOf(user, old.job_id)));
      return { ok: true };
    }],

    ['PUT', '/api/payments/:id', async ({ user, params, body }) => {
      const old = await owned(user, 'payment', params.id);
      await update('payment', old.id, v.payment(body, await jobOf(user, old.job_id)));
      return { ok: true };
    }],

    ...Object.entries(TABLES).map(([path, table]) =>
      ['DELETE', `/api/${path}/:id`, async ({ user, params }) => {
        await db.run(`DELETE FROM ${table} WHERE id = ?`, (await owned(user, table, params.id)).id);
        return { ok: true };
      }]),

    ['GET', '/api/jobs/:id/summary', async ({ user, params, query }) => {
      const today = todayFrom(query);
      const period = v.period(query.get('period'));
      const data = await loadAll(user, period, period);
      const job = data.jobs.find((j) => j.id === params.id) ?? fail('Работа не найдена', 404);
      return { ...view(data, job, period, today), nextPay: nextPay(job, today) };
    }],

    ['GET', '/api/overview', async ({ user, query }) => {
      const today = todayFrom(query);
      const period = v.period(query.get('period'));
      const data = await loadAll(user, period, period);
      const jobs = data.jobs
        .map((job) => ({ job, summary: view(data, job, period, today).summary, nextPay: nextPay(job, today) }))
        .filter((x) => x.job.is_active || x.summary.status !== 'none');
      return { jobs, totals: totals(jobs) };
    }],

    ['GET', '/api/history', async ({ user, query }) => {
      const year = query.get('year');
      if (!/^\d{4}$/.test(year ?? '')) fail('Неверный год');
      const data = await loadAll(user, `${year}-01`, `${year}-12`);
      const items = data.jobs.flatMap((job) => activePeriods(data, job)
        .map((period) => ({ period, job, summary: view(data, job, period, todayFrom(query)).summary })));
      items.sort((a, b) => (a.period < b.period ? 1 : a.period > b.period ? -1 : 0));
      return { items, totals: totals(items) };
    }],

    ['GET', '/api/export/:name', async ({ user, params, query }) => {
      const name = params.name.replace(/\.csv$/, '');
      if (!Object.hasOwn(exporters, name)) fail('Нет такого файла', 404);
      const data = await loadAll(user);
      const rows = data.jobs.flatMap((j) => exporters[name](data, j, todayFrom(query)));
      return { file: `${name}.csv`, content: csv([headers[name], ...rows]) };
    }],
  ];
}

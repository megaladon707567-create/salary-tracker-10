import { randomUUID } from 'node:crypto';
import { transaction } from './db.js';
import { CURRENCIES, calculate, calendarWorkingDays, isDate, nextPay, shiftLength } from './domain.js';
import * as v from './validate.js';

const { fail } = v;
const TABLES = { entries: 'work_entry', adjustments: 'adjustment', payments: 'payment' };

export function createApi(db) {
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  // Имена таблиц и колонок приходят только из этого кода, значения всегда передаются параметрами.
  const insert = (table, row) => {
    const keys = Object.keys(row);
    run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, ...Object.values(row));
  };
  const update = (table, id, row) =>
    run(`UPDATE ${table} SET ${Object.keys(row).map((k) => `${k} = ?`).join(',')} WHERE id = ?`, ...Object.values(row), id);

  const jobOf = (user, id) =>
    get('SELECT * FROM job WHERE id = ? AND user_id = ?', id, user.id) ?? fail('Работа не найдена', 404);
  const ratesOf = (jobId) => all('SELECT * FROM rate WHERE job_id = ? ORDER BY effective_from', jobId);
  const owned = (user, table, id) =>
    get(`SELECT t.* FROM ${table} t JOIN job j ON j.id = t.job_id WHERE t.id = ? AND j.user_id = ?`, id, user.id)
    ?? fail('Запись не найдена', 404);
  const todayFrom = (q) => (isDate(q.get('today')) ? q.get('today') : new Date().toISOString().slice(0, 10));

  function load(job, period, today) {
    const rates = ratesOf(job.id);
    const entries = all(`SELECT * FROM work_entry WHERE job_id = ? AND work_date BETWEEN ? AND ?
      ORDER BY work_date, start_min`, job.id, `${period}-01`, `${period}-31`);
    const adjustments = all(`SELECT * FROM adjustment WHERE job_id = ? AND period_from <= ?
      AND (period_to IS NULL OR period_to >= ?) ORDER BY rowid`, job.id, period, period);
    const payments = all('SELECT * FROM payment WHERE job_id = ? AND period = ? ORDER BY paid_date', job.id, period);
    const override = get('SELECT working_days FROM period_override WHERE job_id = ? AND period = ?', job.id, period);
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

  function activePeriods(jobId) {
    return all(`SELECT substr(work_date, 1, 7) AS p FROM work_entry WHERE job_id = ?
      UNION SELECT period FROM payment WHERE job_id = ?
      UNION SELECT period_from FROM adjustment WHERE job_id = ? AND period_from = period_to`,
    jobId, jobId, jobId).map((r) => r.p);
  }

  function entryWarnings(user, job, rows) {
    const out = new Set();
    const span = (e) => {
      const from = Date.parse(e.work_date) / 60000 + e.start_min;
      return [from, from + shiftLength(e.start_min, e.end_min)];
    };
    for (const row of rows) {
      if (row.start_min == null) continue;
      if (shiftLength(row.start_min, row.end_min) > 960) out.add('Смена длиннее 16 часов');
      const [a, b] = span(row);
      const near = all(`SELECT e.*, j.name FROM work_entry e JOIN job j ON j.id = e.job_id
        WHERE j.user_id = ? AND e.id <> ? AND e.start_min IS NOT NULL
        AND e.work_date BETWEEN date(?, '-1 day') AND date(?, '+1 day')`, user.id, row.id, row.work_date, row.work_date);
      for (const other of near) {
        const [c, d] = span(other);
        if (a < d && c < b) out.add(`Смена ${row.work_date} пересекается с другой: ${other.name}`);
      }
    }
    if (job.pay_type === 'salary') {
      for (const p of new Set(rows.map((r) => r.work_date.slice(0, 7)))) {
        const { summary } = load(job, p, `${p}-01`);
        if (summary.count > summary.workingDays) out.add(`За ${p} отмечено дней больше, чем рабочих`);
      }
    }
    return [...out];
  }

  function noDuplicateDay(job, row) {
    if (job.pay_type !== 'salary') return;
    if (get('SELECT 1 FROM work_entry WHERE job_id = ? AND work_date = ? AND id <> ?', job.id, row.work_date, row.id)) {
      fail(`День ${row.work_date} уже отмечен`, 409);
    }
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
    entries: (job) => all('SELECT * FROM work_entry WHERE job_id = ? ORDER BY work_date', job.id)
      .map((e) => [safeText(job.name), e.work_date, time(e.start_min), time(e.end_min), e.break_min, safeText(e.note)]),
    adjustments: (job) => all('SELECT * FROM adjustment WHERE job_id = ? ORDER BY period_from', job.id)
      .map((a) => [safeText(job.name), a.kind, a.category, a.mode,
        a.mode === 'fixed' ? money(a.value, job.currency) : (a.value / 100).toFixed(2),
        a.mode === 'fixed' ? job.currency : '%', a.period_from, a.period_to ?? '', safeText(a.comment)]),
    payments: (job) => all('SELECT * FROM payment WHERE job_id = ? ORDER BY paid_date', job.id)
      .map((p) => [safeText(job.name), p.period, p.paid_date, money(p.amount, job.currency), job.currency, p.kind, p.method]),
    summary: (job, today) => activePeriods(job.id).sort().map((p) => {
      const { summary: s } = load(job, p, today);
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
    ['GET', '/api/jobs', ({ user }) =>
      all('SELECT * FROM job WHERE user_id = ? ORDER BY is_active DESC, rowid', user.id)
        .map((j) => ({ ...j, rates: ratesOf(j.id) }))],

    ['POST', '/api/jobs', ({ user, body }) => {
      const row = { id: randomUUID(), user_id: user.id, ...v.job(body) };
      const first = v.amount(body.rate);
      transaction(db, () => {
        insert('job', row);
        insert('rate', { id: randomUUID(), job_id: row.id, amount: first, effective_from: row.start_date });
      });
      return { id: row.id };
    }],

    ['PUT', '/api/jobs/:id', ({ user, params, body }) => {
      const old = jobOf(user, params.id);
      const next = v.job(body);
      const used = get(`SELECT 1 FROM work_entry WHERE job_id = ? UNION SELECT 1 FROM payment WHERE job_id = ?
        UNION SELECT 1 FROM adjustment WHERE job_id = ?`, old.id, old.id, old.id);
      if (used && (next.pay_type !== old.pay_type || next.currency !== old.currency)) {
        fail('Тип оплаты и валюту нельзя изменить: по этой работе уже есть записи', 409);
      }
      transaction(db, () => {
        if (next.start_date !== old.start_date) {
          const rates = ratesOf(old.id);
          const month = next.start_date.slice(0, 7);
          if (get('SELECT 1 FROM work_entry WHERE job_id = ? AND work_date < ?', old.id, next.start_date)
            || get('SELECT 1 FROM payment WHERE job_id = ? AND period < ?', old.id, month)
            || get('SELECT 1 FROM adjustment WHERE job_id = ? AND period_from < ?', old.id, month)) {
            fail('До новой даты начала уже есть записи', 409);
          }
          if (rates[1] && rates[1].effective_from <= next.start_date) fail('До новой даты начала уже менялась ставка', 409);
          update('rate', rates[0].id, { effective_from: next.start_date });
        }
        update('job', old.id, next);
      });
      return { ok: true };
    }],

    ['DELETE', '/api/jobs/:id', ({ user, params }) => {
      run('DELETE FROM job WHERE id = ?', jobOf(user, params.id).id);
      return { ok: true };
    }],

    ['POST', '/api/jobs/:id/rates', ({ user, params, body, query }) => {
      const job = jobOf(user, params.id);
      const row = { id: randomUUID(), job_id: job.id, amount: v.amount(body.amount), effective_from: v.date(body.effective_from) };
      if (row.effective_from < job.start_date) fail('Ставка не может начинаться раньше учёта');
      if (get('SELECT 1 FROM rate WHERE job_id = ? AND effective_from = ?', job.id, row.effective_from)) {
        fail('На эту дату ставка уже есть. Удалите её или выберите другую дату', 409);
      }
      insert('rate', row);
      return { id: row.id, warnings: row.effective_from < todayFrom(query) ? ['Ставка действует с прошедшей даты: старые расчёты изменятся'] : [] };
    }],

    ['PUT', '/api/rates/:id', ({ user, params, body }) => {
      const rate = owned(user, 'rate', params.id);
      update('rate', rate.id, { amount: v.amount(body.amount) });
      return { ok: true };
    }],

    ['DELETE', '/api/rates/:id', ({ user, params }) => {
      const rate = owned(user, 'rate', params.id);
      if (ratesOf(rate.job_id)[0].id === rate.id) fail('Первую ставку нельзя удалить, но можно изменить', 409);
      run('DELETE FROM rate WHERE id = ?', rate.id);
      return { ok: true };
    }],

    ['PUT', '/api/jobs/:id/periods/:period', ({ user, params, body }) => {
      const job = jobOf(user, params.id);
      const period = v.period(params.period);
      const days = v.workingDays(body.working_days);
      if (days == null) run('DELETE FROM period_override WHERE job_id = ? AND period = ?', job.id, period);
      else run('INSERT OR REPLACE INTO period_override VALUES (?, ?, ?)', job.id, period, days);
      return { ok: true };
    }],

    // Можно передать несколько дат сразу: сохраняются либо все, либо ни одной.
    ['POST', '/api/jobs/:id/entries', ({ user, params, body }) => {
      const job = jobOf(user, params.id);
      const dates = body.dates ?? [body.work_date];
      if (!Array.isArray(dates) || !dates.length || dates.length > 31) fail('Выберите от 1 до 31 дня');
      const rows = dates.map((d) => ({ id: randomUUID(), job_id: job.id, ...v.entry({ ...body, work_date: d }, job) }));
      transaction(db, () => rows.forEach((r) => { noDuplicateDay(job, r); insert('work_entry', r); }));
      return { ids: rows.map((r) => r.id), warnings: entryWarnings(user, job, rows) };
    }],

    ['POST', '/api/jobs/:id/adjustments', ({ user, params, body }) => {
      const job = jobOf(user, params.id);
      const row = { id: randomUUID(), job_id: job.id, ...v.adjustment(body, job) };
      insert('adjustment', row);
      return { id: row.id };
    }],

    ['POST', '/api/jobs/:id/payments', ({ user, params, body }) => {
      const job = jobOf(user, params.id);
      const row = { id: randomUUID(), job_id: job.id, ...v.payment(body, job) };
      insert('payment', row);
      return { id: row.id };
    }],

    ['PUT', '/api/entries/:id', ({ user, params, body }) => {
      const old = owned(user, 'work_entry', params.id);
      const job = jobOf(user, old.job_id);
      const row = { id: old.id, ...v.entry(body, job) };
      noDuplicateDay(job, row);
      update('work_entry', old.id, row);
      return { warnings: entryWarnings(user, job, [row]) };
    }],

    ['PUT', '/api/adjustments/:id', ({ user, params, body }) => {
      const old = owned(user, 'adjustment', params.id);
      update('adjustment', old.id, v.adjustment(body, jobOf(user, old.job_id)));
      return { ok: true };
    }],

    ['PUT', '/api/payments/:id', ({ user, params, body }) => {
      const old = owned(user, 'payment', params.id);
      update('payment', old.id, v.payment(body, jobOf(user, old.job_id)));
      return { ok: true };
    }],

    ...Object.entries(TABLES).map(([path, table]) =>
      ['DELETE', `/api/${path}/:id`, ({ user, params }) => {
        run(`DELETE FROM ${table} WHERE id = ?`, owned(user, table, params.id).id);
        return { ok: true };
      }]),

    ['GET', '/api/jobs/:id/summary', ({ user, params, query }) => {
      const today = todayFrom(query);
      const job = jobOf(user, params.id);
      return { ...load(job, v.period(query.get('period')), today), nextPay: nextPay(job, today) };
    }],

    ['GET', '/api/overview', ({ user, query }) => {
      const today = todayFrom(query);
      const period = v.period(query.get('period'));
      const jobs = all('SELECT * FROM job WHERE user_id = ? ORDER BY rowid', user.id)
        .map((job) => ({ job, summary: load(job, period, today).summary, nextPay: nextPay(job, today) }))
        .filter((x) => x.job.is_active || x.summary.status !== 'none');
      return { jobs, totals: totals(jobs) };
    }],

    ['GET', '/api/history', ({ user, query }) => {
      const year = query.get('year');
      if (!/^\d{4}$/.test(year ?? '')) fail('Неверный год');
      const items = all('SELECT * FROM job WHERE user_id = ?', user.id).flatMap((job) =>
        activePeriods(job.id).filter((p) => p.startsWith(year))
          .map((period) => ({ period, job, summary: load(job, period, todayFrom(query)).summary })));
      items.sort((a, b) => (a.period < b.period ? 1 : -1));
      return { items, totals: totals(items) };
    }],

    ['GET', '/api/export/:name', ({ user, params, query }) => {
      const name = params.name.replace(/\.csv$/, '');
      if (!Object.hasOwn(exporters, name)) fail('Нет такого файла', 404);
      const rows = all('SELECT * FROM job WHERE user_id = ?', user.id).flatMap((j) => exporters[name](j, todayFrom(query)));
      return { file: `${name}.csv`, content: csv([headers[name], ...rows]) };
    }],
  ];
}

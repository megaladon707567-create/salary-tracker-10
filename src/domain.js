// Расчёт зарплаты. Модуль не знает ни о базе, ни об HTTP.
// Деньги: целые числа в минимальных единицах валюты. Проценты: сотые доли (12% = 1200).

export const CURRENCIES = {
  UZS: 2, RUB: 2, USD: 2, EUR: 2, KZT: 2, KGS: 2, TJS: 2, TRY: 2, GBP: 2, JPY: 0, KRW: 0,
};

const pad = (n) => String(n).padStart(2, '0');

export function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export const isPeriod = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

export function daysInMonth(period) {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function shiftPeriod(period, delta) {
  const [y, m] = period.split('-').map(Number);
  const i = y * 12 + (m - 1) + delta;
  return `${String(Math.floor(i / 12)).padStart(4, '0')}-${pad((i % 12) + 1)}`;
}

// Если такого числа в месяце нет, берётся последний день.
export const dayInPeriod = (period, day) => `${period}-${pad(Math.min(day, daysInMonth(period)))}`;

export const paydayFor = (job, period) =>
  dayInPeriod(shiftPeriod(period, job.payday_offset), job.payday_day);

export function nextPay(job, today) {
  const start = today.slice(0, 7);
  const options = [];
  for (const p of [start, shiftPeriod(start, 1)]) {
    if (job.advance_day) options.push({ date: dayInPeriod(p, job.advance_day), kind: 'advance' });
    options.push({ date: dayInPeriod(p, job.payday_day), kind: 'salary' });
  }
  const next = options.filter((o) => o.date >= today).sort((a, b) => (a.date < b.date ? -1 : 1))[0];
  const days = Math.round((Date.parse(next.date) - Date.parse(today)) / 86400000);
  return { ...next, days };
}

// Бит 0 = понедельник, бит 6 = воскресенье.
export function calendarWorkingDays(period, mask) {
  let count = 0;
  for (let d = 1; d <= daysInMonth(period); d++) {
    const dow = (new Date(`${period}-${pad(d)}T00:00:00Z`).getUTCDay() + 6) % 7;
    if (mask & (1 << dow)) count++;
  }
  return count;
}

export function shiftLength(start, end) {
  if (start == null || end == null) return null;
  return end < start ? end - start + 1440 : end - start;
}

export function rateOn(rates, date) {
  let found = null;
  for (const r of rates) {
    if (r.effective_from <= date && (!found || r.effective_from > found.effective_from)) found = r;
  }
  if (!found) throw new Error(`Нет ставки на дату ${date}`);
  return found.amount;
}

// Деление с округлением половины вверх, для неотрицательных чисел.
const divRound = (num, den) => Number((num * 2n + den) / (den * 2n));

export function calculate({ job, period, rates, entries, adjustments, payments, workingDays, today }) {
  const isOneOff = (a) => a.period_from === a.period_to;
  const active = entries.length > 0 || payments.length > 0 || adjustments.some(isOneOff);
  // Постоянные удержания не создают долг в месяце, где работы не было.
  const applied = active ? adjustments : [];

  let sum = 0n;
  let minutes = 0;
  for (const e of entries) {
    const rate = BigInt(rateOn(rates, e.work_date));
    const worked = Math.max(0, (shiftLength(e.start_min, e.end_min) ?? 0) - e.break_min);
    minutes += worked;
    sum += job.pay_type === 'hourly' ? rate * BigInt(worked) : rate;
  }
  const divisor = job.pay_type === 'hourly' ? 60 : job.pay_type === 'salary' ? workingDays : 1;
  const base = divRound(sum, BigInt(divisor));

  const price = (a, from) =>
    a.mode === 'fixed' ? a.value : divRound(BigInt(Math.max(0, from)) * BigInt(a.value), 10000n);
  const bonuses = applied.filter((a) => a.kind === 'bonus').map((a) => ({ ...a, amount: price(a, base) }));
  const accrued = bonuses.reduce((s, a) => s + a.amount, base);
  const deductions = applied
    .filter((a) => a.kind === 'deduction')
    .map((a) => ({ ...a, amount: price(a, accrued) }));
  const withheld = deductions.reduce((s, a) => s + a.amount, 0);
  const net = accrued - withheld;
  const paid = payments.reduce((s, p) => s + p.amount, 0);
  const remaining = net - paid;
  const payday = paydayFor(job, period);

  let status = 'match';
  if (!active) status = 'none';
  else if (remaining < 0) status = 'over';
  else if (remaining > 0) status = today <= payday ? 'pending' : 'under';

  return {
    base, bonuses, accrued, deductions, withheld, net, paid, remaining,
    payday, status, minutes, count: entries.length,
    workingDays: job.pay_type === 'salary' ? workingDays : null,
    negativeNet: net < 0,
  };
}

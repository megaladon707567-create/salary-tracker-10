import test from 'node:test';
import assert from 'node:assert/strict';
import { calculate, calendarWorkingDays, nextPay, paydayFor, shiftLength } from '../src/domain.js';

const job = (over = {}) => ({ pay_type: 'hourly', payday_day: 5, payday_offset: 1, advance_day: null, ...over });
const calc = (over) => calculate({
  job: job(), period: '2026-06', rates: [{ amount: 2500000, effective_from: '2026-01-01' }],
  entries: [], adjustments: [], payments: [], workingDays: 22, today: '2026-06-30', ...over,
});
const shift = (work_date, start_min, end_min, break_min = 0) => ({ work_date, start_min, end_min, break_min });
const days = (n) => Array.from({ length: n }, (_, i) => shift(`2026-06-${String(i + 1).padStart(2, '0')}`, null, null));

test('T1: оклад, премия, удержание и аванс', () => {
  const r = calc({
    job: job({ pay_type: 'salary' }), entries: days(20),
    rates: [{ amount: 1000000000, effective_from: '2026-01-01' }],
    adjustments: [
      { kind: 'bonus', mode: 'fixed', value: 100000000, period_from: '2026-06', period_to: '2026-06' },
      { kind: 'deduction', mode: 'percent', value: 1200, period_from: '2026-01', period_to: null },
    ],
    payments: [{ amount: 400000000 }],
  });
  assert.equal(r.base, 909090909);
  assert.equal(r.accrued, 1009090909);
  assert.equal(r.withheld, 121090909);
  assert.equal(r.net, 888000000);
  assert.equal(r.remaining, 488000000);
});

test('T2: смена через полночь с перерывом', () => {
  assert.equal(shiftLength(1320, 360), 480);
  assert.equal(calc({ entries: [shift('2026-06-10', 1320, 360, 30)] }).base, 18750000);
});

test('T3: новая ставка действует с указанной даты', () => {
  const r = calc({
    rates: [{ amount: 2500000, effective_from: '2026-01-01' }, { amount: 3000000, effective_from: '2026-06-15' }],
    entries: [shift('2026-06-14', 540, 1020), shift('2026-06-15', 540, 1020)],
  });
  assert.equal(r.base, 44000000);
});

test('T4: 31-е число превращается в последний день месяца', () => {
  assert.equal(paydayFor({ payday_day: 31, payday_offset: 0 }, '2027-02'), '2027-02-28');
  assert.equal(paydayFor({ payday_day: 31, payday_offset: 1 }, '2026-12'), '2027-01-31');
});

test('T5: статусы сверки вокруг дня зарплаты', () => {
  const entries = [shift('2026-06-10', 540, 600)];
  assert.equal(calc({ entries, today: '2026-07-05' }).status, 'pending');
  assert.equal(calc({ entries, today: '2026-07-06' }).status, 'under');
  assert.equal(calc({ entries, payments: [{ amount: 2500000 }] }).status, 'match');
  assert.equal(calc({ entries, payments: [{ amount: 2500001 }] }).status, 'over');
  assert.equal(calc({}).status, 'none');
});

test('постоянное удержание не создаёт долг в пустом месяце', () => {
  const adjustments = [{ kind: 'deduction', mode: 'fixed', value: 500, period_from: '2026-01', period_to: null }];
  assert.equal(calc({ adjustments }).net, 0);
});

test('отдельные смены не округляются', () => {
  const entries = [1, 2, 3].map((d) => shift(`2026-06-0${d}`, 540, 560));
  assert.equal(calc({ rates: [{ amount: 100, effective_from: '2026-01-01' }], entries }).base, 100);
});

test('рабочие дни и ближайшая выплата', () => {
  assert.equal(calendarWorkingDays('2026-06', 31), 22);
  const j = { advance_day: 20, payday_day: 5 };
  assert.deepEqual(nextPay(j, '2026-12-25'), { date: '2027-01-05', kind: 'salary', days: 11 });
  assert.deepEqual(nextPay(j, '2026-12-20'), { date: '2026-12-20', kind: 'advance', days: 0 });
});

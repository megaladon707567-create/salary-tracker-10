import { CURRENCIES, isDate, isPeriod, shiftLength } from './domain.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const fail = (message, status = 400) => { throw new HttpError(status, message); };

const MAX_AMOUNT = 1e12;

const int = (v, min, max, message) =>
  (Number.isSafeInteger(v) && v >= min && v <= max ? v : fail(message));
const oneOf = (v, list, message) => (list.includes(v) ? v : fail(message));
const text = (v, max, message) => {
  if (v == null) return '';
  if (typeof v !== 'string' || v.trim().length > max) fail(message);
  return v.trim();
};
const minute = (v) => (v == null ? null : int(v, 0, 1439, 'Неверное время'));

export const date = (v, message = 'Неверная дата') => (isDate(v) ? v : fail(message));
export const period = (v) => (isPeriod(v) ? v : fail('Неверный месяц'));
export const amount = (v) => int(v, 1, MAX_AMOUNT, 'Сумма должна быть больше нуля и не слишком большой');

export function credentials(b) {
  const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Введите правильный email');
  if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) {
    fail('Пароль должен быть от 8 до 200 символов');
  }
  return { email, password: b.password };
}

function times(start, end, breakMin) {
  if ((start == null) !== (end == null)) fail('Укажите и начало, и конец смены');
  if (start == null) {
    if (breakMin > 0) fail('Перерыв можно указать только вместе со временем смены');
    return;
  }
  if (start === end) fail('Начало и конец смены совпадают');
  if (breakMin >= shiftLength(start, end)) fail('Перерыв должен быть короче смены');
}

export function job(b) {
  const name = text(b.name, 60, 'Название не длиннее 60 символов');
  if (!name) fail('Введите название работы');
  const out = {
    name,
    pay_type: oneOf(b.pay_type, ['salary', 'hourly', 'shift'], 'Неверный тип оплаты'),
    currency: oneOf(b.currency, Object.keys(CURRENCIES), 'Неизвестная валюта'),
    start_date: date(b.start_date, 'Неверная дата начала'),
    weekdays_mask: int(b.weekdays_mask ?? 31, 1, 127, 'Выберите хотя бы один рабочий день'),
    advance_day: b.advance_day == null ? null : int(b.advance_day, 1, 31, 'День аванса: от 1 до 31'),
    payday_day: int(b.payday_day, 1, 31, 'День зарплаты: от 1 до 31'),
    payday_offset: int(b.payday_offset ?? 0, 0, 1, 'Неверный месяц зарплаты'),
    default_start: minute(b.default_start),
    default_end: minute(b.default_end),
    default_break: int(b.default_break ?? 0, 0, 1439, 'Неверный перерыв'),
    is_active: b.is_active === false || b.is_active === 0 ? 0 : 1,
  };
  times(out.default_start, out.default_end, out.default_break);
  return out;
}

export function entry(b, jobRow) {
  const out = {
    work_date: date(b.work_date),
    start_min: minute(b.start_min),
    end_min: minute(b.end_min),
    break_min: int(b.break_min ?? 0, 0, 1439, 'Неверный перерыв'),
    note: text(b.note, 200, 'Заметка не длиннее 200 символов'),
  };
  if (jobRow.pay_type === 'hourly' && (out.start_min == null || out.end_min == null)) {
    fail('Для почасовой оплаты укажите начало и конец');
  }
  times(out.start_min, out.end_min, out.break_min);
  if (out.work_date < jobRow.start_date) fail(`Учёт этой работы начинается с ${jobRow.start_date}`);
  return out;
}

export function adjustment(b, jobRow) {
  const kind = oneOf(b.kind, ['bonus', 'deduction'], 'Неверный вид записи');
  const mode = oneOf(b.mode, ['fixed', 'percent'], 'Неверный способ расчёта');
  const out = {
    kind,
    category: oneOf(b.category, ['bonus', 'extra', 'fine', 'tax', 'other'], 'Неверная категория'),
    mode,
    value: mode === 'fixed' ? amount(b.value) : int(b.value, 1, 100000, 'Процент должен быть от 0,01 до 1000'),
    period_from: period(b.period_from),
    period_to: b.period_to == null ? null : period(b.period_to),
    comment: text(b.comment, 200, 'Комментарий не длиннее 200 символов'),
  };
  if (kind === 'deduction' && mode === 'percent' && out.value > 10000) fail('Удержание не может быть больше 100%');
  if (out.period_to && out.period_to < out.period_from) fail('Последний месяц раньше первого');
  if (out.period_from < jobRow.start_date.slice(0, 7)) fail('Месяц раньше начала учёта');
  return out;
}

export function payment(b, jobRow) {
  const out = {
    period: period(b.period),
    paid_date: date(b.paid_date),
    amount: amount(b.amount),
    kind: oneOf(b.kind, ['advance', 'salary', 'bonus'], 'Неверный вид выплаты'),
    method: oneOf(b.method, ['card', 'cash'], 'Неверный способ выплаты'),
  };
  if (out.period < jobRow.start_date.slice(0, 7)) fail('Месяц раньше начала учёта');
  return out;
}

export const workingDays = (v) => (v == null ? null : int(v, 1, 31, 'Рабочих дней: от 1 до 31'));
